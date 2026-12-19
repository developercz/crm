import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import type { Db, Tx } from './db.js'
import type { EventInput, EventWriter } from './events.js'
import type { PolicyReader } from './policies.js'
import { writeAudit } from './audit.js'

// Kontext úlohy. Změny dělá systém, takže actor je system a audit nemá uživatele.
export type JobContext = {
  tx: Tx
  policies: PolicyReader
  correlationId: string
  event(input: Omit<EventInput, 'actor' | 'correlationId'>): Promise<void>
  audit(action: string, entityType: string, entityId: string, changedFields?: string[], reason?: string | null): Promise<void>
}

export type Job = { name: string; intervalSeconds: number; run(ctx: JobContext): Promise<number> }

// Kontext úlohy, která si transakce řídí sama. Mimo transakci smí volat síť, například Keycloak (ADR-138),
// a změny zapisuje krátkými transakcemi přes transaction. Ta nejdřív ověří, že úloha lease ještě drží,
// jinak skončí chybou a nic nezapíše, protože úlohu mezitím mohl převzít jiný pod.
export type OwnTransactionContext = {
  db: Db
  policies: PolicyReader
  correlationId: string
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

// Plánovač úloh v procesu, úloha běží jen v jedné replice (ADR-103). Běžná úloha běží v jedné transakci
// s transakčním advisory zámkem. Úloha s vlastními transakcemi drží lease a mezi transakcemi nemá otevřenou žádnou.
export class Scheduler {
  private timer: NodeJS.Timeout | null = null
  private running = false
  private readonly lastRun = new Map<string, number>()

  constructor(
    private readonly db: Db,
    private readonly jobs: AnyJob[],
    private readonly events: EventWriter,
    private readonly policies: PolicyReader,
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
          this.lastRun.set(job.name, Date.now())
          await this.run(job.name).catch((e) => onError(job.name, e))
        }
      } finally {
        this.running = false
      }
    }, 5000)
  }

  async stop() {
    if (this.timer) clearInterval(this.timer)
    while (this.running) await new Promise((r) => setTimeout(r, 20))
  }

  // Jeden běh úlohy. Vrací počet zpracovaných položek, nebo null, když běží jinde.
  async run(name: string): Promise<number | null> {
    const job = this.jobs.find((j) => j.name === name)
    if (!job) throw new Error(`Neznámá úloha ${name}`)
    const correlationId = `job:${name}:${randomUUID()}`
    if ('transactions' in job) return this.runOwn(job, correlationId)
    return this.db.transaction().execute(async (tx) => {
      const lock = await sql<{ ok: boolean }>`SELECT pg_try_advisory_xact_lock(hashtext(${'job:' + name})) AS ok`.execute(tx)
      if (!lock.rows[0]?.ok) return null
      return job.run(this.context(tx, correlationId))
    })
  }

  private context(tx: Tx, correlationId: string): JobContext {
    return {
      tx,
      policies: this.policies,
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
        correlationId,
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

// Úklid podle ADR-61: zpracované události po 30 dnech, klíče idempotence po 24 hodinách. Dead letter zůstává.
export const housekeepingJob: Job = {
  name: 'platform.housekeeping',
  intervalSeconds: 3600,
  async run({ tx }) {
    const outbox = await sql`DELETE FROM platform.outbox WHERE published_at < now() - interval '30 days'`.execute(tx)
    const inbox = await sql`DELETE FROM platform.inbox WHERE status = 'processed' AND processed_at < now() - interval '30 days'`.execute(tx)
    const keys = await sql`DELETE FROM platform.idempotency_keys WHERE created_at < now() - interval '24 hours'`.execute(tx)
    return Number(outbox.numAffectedRows ?? 0n) + Number(inbox.numAffectedRows ?? 0n) + Number(keys.numAffectedRows ?? 0n)
  },
}
