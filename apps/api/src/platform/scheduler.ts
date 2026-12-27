import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import type { Db, Tx } from './db.js'
import type { EventInput, EventWriter } from './events.js'
import type { PolicyReader } from './policies.js'
import { customValueHistoryRetentionJob } from './custom-value-history.js'
import { writeAudit } from './audit.js'
import type { FeatureReader } from './features.js'
import type { ModuleDefinition } from './modules.js'
import { withSpan } from './tracing.js'
import { purgeQuotaDaily } from './quota-daily.js'

// Kontext úlohy. Změny dělá systém, takže actor je system a audit nemá uživatele.
export type JobContext = {
  tx: Tx
  policies: PolicyReader
  features: FeatureReader
  correlationId: string
  event(input: Omit<EventInput, 'actor' | 'correlationId'>): Promise<void>
  audit(action: string, entityType: string, entityId: string, changedFields?: string[], reason?: string | null): Promise<void>
}

export type Job = { name: string; intervalSeconds: number; run(ctx: JobContext): Promise<number> }

// Kontext úlohy, která si transakce řídí sama. Mimo transakci smí volat síť, například Keycloak (ADR-138),
// a změny zapisuje krátkými transakcemi přes transaction. Ta nejdřív ověří, že úloha lease ještě drží,
// jinak skončí chybou a nic nezapíše, protože úlohu mezitím mohl převzít jiný pod.
// signal se přeruší při řízeném ukončení podu. Dlouhá úloha, například běh importu (ADR-143), ho kontroluje mezi
// transakcemi a předává síťovým voláním, aby pod skončil v rámci terminationGracePeriodSeconds a práci převzal jiný.
export type OwnTransactionContext = {
  db: Db
  policies: PolicyReader
  features: FeatureReader
  correlationId: string
  signal: AbortSignal
  transaction<T>(fn: (ctx: JobContext) => Promise<T>): Promise<T>
}

// Úloha bez obalující transakce. Exkluzivitu mezi pody drží lease v platform.job_leases na leaseSeconds.
// leaseSeconds musí pokrýt nejdelší běh úlohy včetně limitů síťových volání.
export type OwnTransactionJob = {
  name: string
  intervalSeconds: number
  transactions: 'own'
  leaseSeconds: number
  run(ctx: OwnTransactionContext): Promise<number>
}

export type AnyJob = Job | OwnTransactionJob

// Úloha přiřazená modulu registru. Úloha vypnutého modulu neběží (ADR-137), platí pro oba druhy úloh.
// Sestavuje ji jobsOf z registru.
export type ModuleJob = AnyJob & { module: string }

// Plánovač úloh v procesu, úloha běží jen v jedné replice (ADR-103). Běžná úloha běží v jedné transakci
// s transakčním advisory zámkem. Úloha s vlastními transakcemi drží lease a mezi transakcemi nemá otevřenou žádnou.
// Úlohu vypnutého modulu přeskočí a nezapíše jí čas běhu, takže po zapnutí poběží v nejbližším cyklu (ADR-137).
// Zmeškané běhy úloha dohání jen svou vlastní logikou, například processes.sla najde všechny propadlé lhůty sama.
export class Scheduler {
  private timer: NodeJS.Timeout | null = null
  private running = false
  private readonly lastRun = new Map<string, number>()
  // Přeruší rozběhnuté úlohy s vlastními transakcemi při stop().
  private readonly stopping = new AbortController()

  constructor(
    private readonly db: Db,
    private readonly jobs: ModuleJob[],
    private readonly events: EventWriter,
    private readonly policies: PolicyReader,
    private readonly features: FeatureReader,
  ) {
    const names = jobs.map((j) => j.name)
    if (new Set(names).size !== names.length) throw new Error('Plánovač má dvě úlohy se stejným názvem')
  }

  start(onError: (job: string, e: unknown) => void) {
    this.timer = setInterval(async () => {
      if (this.running) return
      this.running = true
      try {
        for (const job of this.jobs) {
          if (Date.now() - (this.lastRun.get(job.name) ?? 0) < job.intervalSeconds * 1000) continue
          const enabled = await this.features.moduleEnabled(job.module).catch((e) => {
            onError(job.name, e)
            return false
          })
          if (!enabled) continue
          this.lastRun.set(job.name, Date.now())
          await this.run(job.name).catch((e) => onError(job.name, e))
        }
      } finally {
        this.running = false
      }
    }, 5000)
  }

  // Zastaví plánovač. Úloze s vlastními transakcemi přeruší signal a počká, až skončí. Běžná úloha v jedné transakci doběhne.
  async stop() {
    if (this.timer) clearInterval(this.timer)
    this.stopping.abort()
    while (this.running) await new Promise((r) => setTimeout(r, 20))
  }

  // Jeden běh úlohy. Vrací počet zpracovaných položek, nebo null, když běží jinde nebo je její modul vypnutý.
  async run(name: string): Promise<number | null> {
    const job = this.jobs.find((j) => j.name === name)
    if (!job) throw new Error(`Neznámá úloha ${name}`)
    if (!(await this.features.moduleEnabled(job.module))) return null
    if (this.stopping.signal.aborted) return null
    const correlationId = `job:${name}:${randomUUID()}`
    // Každý běh úlohy je samostatná stopa, dotazy a odchozí volání úlohy jsou její potomci. Běh, který převzal jiný
    // pod, nemá crm.job.items.
    return withSpan(`job ${name}`, { root: true, attributes: { 'crm.job.name': name, 'crm.correlation_id': correlationId } }, async (span) => {
      const items = await this.runJob(job, correlationId)
      if (items !== null) span.setAttribute('crm.job.items', items)
      return items
    })
  }

  private async runJob(job: ModuleJob, correlationId: string): Promise<number | null> {
    if ('transactions' in job) return this.runOwn(job, correlationId)
    return this.db.transaction().execute(async (tx) => {
      const lock = await sql<{ ok: boolean }>`SELECT pg_try_advisory_xact_lock(hashtext(${'job:' + job.name})) AS ok`.execute(tx)
      if (!lock.rows[0]?.ok) return null
      return job.run(this.context(tx, correlationId))
    })
  }

  private context(tx: Tx, correlationId: string): JobContext {
    return {
      tx,
      policies: this.policies,
      features: this.features,
      correlationId,
      event: async (input) => {
        await this.events.write(tx, { ...input, actor: { type: 'system', id: null }, correlationId })
      },
      audit: (action, entityType, entityId, changedFields = [], reason = null) =>
        writeAudit(tx, { actorType: 'system', actorId: null, action, entityType, entityId, changedFields, reason, correlationId }),
    }
  }

  // Běh úlohy s vlastními transakcemi pod lease. Lease se bere i uvolňuje krátkou transakcí.
  // Prošlý lease po pádu podu převezme další běh kteréhokoli podu.
  private async runOwn(job: OwnTransactionJob, correlationId: string): Promise<number | null> {
    const holder = randomUUID()
    const acquired = await sql<{ holder: string }>`
      INSERT INTO platform.job_leases (name, holder, lease_until)
      VALUES (${job.name}, ${holder}, now() + make_interval(secs => ${job.leaseSeconds}))
      ON CONFLICT (name) DO UPDATE SET holder = excluded.holder, lease_until = excluded.lease_until, acquired_at = now()
      WHERE platform.job_leases.lease_until < now()
      RETURNING holder`.execute(this.db)
    if (acquired.rows[0]?.holder !== holder) return null
    try {
      return await job.run({
        db: this.db,
        policies: this.policies,
        features: this.features,
        correlationId,
        signal: this.stopping.signal,
        transaction: (fn) =>
          this.db.transaction().execute(async (tx) => {
            const held = await sql<{ ok: boolean }>`
              SELECT true AS ok FROM platform.job_leases
              WHERE name = ${job.name} AND holder = ${holder} AND lease_until > now() FOR UPDATE`.execute(tx)
            if (!held.rows[0]?.ok) throw new Error(`Úloha ${job.name} ztratila lease, změny se nezapíší`)
            return fn(this.context(tx, correlationId))
          }),
      })
    } finally {
      await sql`DELETE FROM platform.job_leases WHERE name = ${job.name} AND holder = ${holder}`.execute(this.db)
    }
  }
}

// Úklid podle ADR-61: zpracované události po 30 dnech, klíče idempotence po 24 hodinách. Řádek inboxu ve stavu dead
// zůstává a s ním i událost v outboxu, na kterou odkazuje, aby ji šlo přehrát přes replay-cli i po 30 dnech (ADR-135).
export const housekeepingJob: Job & { module: string } = {
  module: 'platform',
  name: 'platform.housekeeping',
  intervalSeconds: 3600,
  async run({ tx }) {
    const outbox = await sql`
      DELETE FROM platform.outbox o WHERE o.published_at < now() - interval '30 days'
        AND NOT EXISTS (SELECT 1 FROM platform.inbox i WHERE i.event_id = o.event_id AND i.status = 'dead')`.execute(tx)
    const inbox = await sql`DELETE FROM platform.inbox WHERE status = 'processed' AND processed_at < now() - interval '30 days'`.execute(tx)
    const keys = await sql`DELETE FROM platform.idempotency_keys WHERE created_at < now() - interval '24 hours'`.execute(tx)
    // Denní čítače kvót starší než 400 dnů (ADR-163).
    const quota = await purgeQuotaDaily(tx)
    return Number(outbox.numAffectedRows ?? 0n) + Number(inbox.numAffectedRows ?? 0n) + Number(keys.numAffectedRows ?? 0n) + quota
  },
}

// Všechny úlohy plánovače s modulem z registru: úklid platformy, další úlohy platformy podle konfigurace
// (například platform.user_status_sync, ADR-138) a úlohy modulů.
export function jobsOf(modules: ModuleDefinition[], platformJobs: AnyJob[] = []): ModuleJob[] {
  return [
    housekeepingJob,
    customValueHistoryRetentionJob,
    ...platformJobs.map((j) => ({ ...j, module: 'platform' })),
    ...modules.flatMap((m) => (m.jobs ?? []).map((j) => ({ ...j, module: m.id }))),
  ]
}
