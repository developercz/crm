import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import type { Db, Tx } from './db.js'
import type { EventInput, EventWriter } from './events.js'
import type { PolicyReader } from './policies.js'
import { writeAudit } from './audit.js'
import type { FeatureReader } from './features.js'
import type { ModuleDefinition } from './modules.js'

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

// Úloha přiřazená modulu registru. Úloha vypnutého modulu neběží (ADR-137). Sestavuje ji jobsOf z registru.
export type ModuleJob = Job & { module: string }

// Plánovač úloh v procesu. Běh drží transakční advisory zámek, takže úloha běží jen v jedné replice (ADR-103).
// Úlohu vypnutého modulu přeskočí a nezapíše jí čas běhu, takže po zapnutí poběží v nejbližším cyklu (ADR-137).
// Zmeškané běhy úloha dohání jen svou vlastní logikou, například processes.sla najde všechny propadlé lhůty sama.
export class Scheduler {
  private timer: NodeJS.Timeout | null = null
  private running = false
  private readonly lastRun = new Map<string, number>()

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

  async stop() {
    if (this.timer) clearInterval(this.timer)
    while (this.running) await new Promise((r) => setTimeout(r, 20))
  }

  // Jeden běh úlohy. Vrací počet zpracovaných položek, nebo null, když běží jinde nebo je její modul vypnutý.
  async run(name: string): Promise<number | null> {
    const job = this.jobs.find((j) => j.name === name)
    if (!job) throw new Error(`Neznámá úloha ${name}`)
    if (!(await this.features.moduleEnabled(job.module))) return null
    return this.db.transaction().execute(async (tx) => {
      const lock = await sql<{ ok: boolean }>`SELECT pg_try_advisory_xact_lock(hashtext(${'job:' + name})) AS ok`.execute(tx)
      if (!lock.rows[0]?.ok) return null
      const correlationId = `job:${name}:${randomUUID()}`
      return job.run({
        tx,
        policies: this.policies,
        features: this.features,
        correlationId,
        event: async (input) => {
          await this.events.write(tx, { ...input, actor: { type: 'system', id: null }, correlationId })
        },
        audit: (action, entityType, entityId, changedFields = [], reason = null) =>
          writeAudit(tx, { actorType: 'system', actorId: null, action, entityType, entityId, changedFields, reason, correlationId }),
      })
    })
  }
}

// Úklid podle ADR-61: zpracované události po 30 dnech, klíče idempotence po 24 hodinách. Dead letter zůstává.
export const housekeepingJob: ModuleJob = {
  module: 'platform',
  name: 'platform.housekeeping',
  intervalSeconds: 3600,
  async run({ tx }) {
    const outbox = await sql`DELETE FROM platform.outbox WHERE published_at < now() - interval '30 days'`.execute(tx)
    const inbox = await sql`DELETE FROM platform.inbox WHERE status = 'processed' AND processed_at < now() - interval '30 days'`.execute(tx)
    const keys = await sql`DELETE FROM platform.idempotency_keys WHERE created_at < now() - interval '24 hours'`.execute(tx)
    return Number(outbox.numAffectedRows ?? 0n) + Number(inbox.numAffectedRows ?? 0n) + Number(keys.numAffectedRows ?? 0n)
  },
}

// Všechny úlohy plánovače s modulem z registru: úklid platformy a úlohy modulů.
export function jobsOf(modules: ModuleDefinition[]): ModuleJob[] {
  return [housekeepingJob, ...modules.flatMap((m) => (m.jobs ?? []).map((j) => ({ ...j, module: m.id })))]
}
