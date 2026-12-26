import { problems } from '../../platform/problem.js'
import type { Admission, AdmissionMetrics, AnalyticsDb } from '../../platform/modules.js'

// Souběh vyhodnocení reportů v podu (ADR-191). Pool reportů má jen REPORTS_POOL_MAX spojení (výchozí 3) a dashboard
// spouští komponenty samostatnými požadavky. Bez omezení by jeden dashboard zabral celý pool a čekající požadavky by
// mezitím držely spojení hlavního poolu v transakci operace. Brána proto pouští nejvýš tolik vyhodnocení, kolik má pool
// spojení, a jednomu uživateli nejvýš o jedno méně, takže report jiného uživatele dostane spojení i během cizího
// dashboardu. Čekající se pouštějí v pořadí příchodu a přeskočí se jen ten, kdo už má svůj strop. Čekání nejvýš tak
// dlouho jako report_statement_timeout_ms, pak 429 rate-limited s Retry-After, protože jde o přetížení, ne o chybu služby.
// Brána platí v jednom podu. Mezi pody souběh omezuje kvóta uživatele (ADR-163) a velikost poolu v každém podu.

type Waiter = { userId: string; resolve(release: () => void): void; timer: NodeJS.Timeout }

export class ReportGate {
  private running = 0
  private readonly perUser = new Map<string, number>()
  private readonly queue: Waiter[] = []
  peak = 0

  constructor(
    readonly slots: number,
    private readonly metrics: AdmissionMetrics | null = null,
  ) {}

  get userLimit(): number {
    return Math.max(1, this.slots - 1)
  }

  private eligible(userId: string): boolean {
    return this.running < this.slots && (this.perUser.get(userId) ?? 0) < this.userLimit
  }

  private start(userId: string): () => void {
    this.running++
    this.perUser.set(userId, (this.perUser.get(userId) ?? 0) + 1)
    this.peak = Math.max(this.peak, this.perUser.get(userId)!)
    this.metrics?.reportsRunning(this.running)
    let released = false
    return () => {
      if (released) return
      released = true
      this.running--
      const left = this.perUser.get(userId)! - 1
      if (left) this.perUser.set(userId, left)
      else this.perUser.delete(userId)
      this.metrics?.reportsRunning(this.running)
      this.drain()
    }
  }

  private drain() {
    for (let i = 0; i < this.queue.length && this.running < this.slots; ) {
      const w = this.queue[i]!
      if (!this.eligible(w.userId)) {
        i++
        continue
      }
      this.queue.splice(i, 1)
      clearTimeout(w.timer)
      w.resolve(this.start(w.userId))
    }
  }

  acquire(userId: string, waitMs: number): Promise<() => void> {
    // Ihned jen tehdy, když nikdo oprávněný nečeká dřív, aby nový požadavek nepředběhl čekající.
    if (this.eligible(userId) && !this.queue.some((w) => this.eligible(w.userId))) {
      this.metrics?.reportAdmission('immediate')
      return Promise.resolve(this.start(userId))
    }
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        userId,
        resolve: (release) => {
          this.metrics?.reportAdmission('queued')
          resolve(release)
        },
        timer: setTimeout(() => {
          const i = this.queue.indexOf(waiter)
          if (i >= 0) this.queue.splice(i, 1)
          this.metrics?.reportAdmission('rejected')
          reject(problems.rateLimited(Math.max(1, Math.ceil(waitMs / 1000))))
        }, waitMs),
      }
      this.queue.push(waiter)
    })
  }
}

// Přijetí pro operace vyhodnocení. Brána patří k poolu reportů instance aplikace (podu) a vzniká s jeho prvním požadavkem.
export function reportAdmission(): { admission: Admission; gate(analytics: AnalyticsDb): ReportGate | undefined } {
  const gates = new WeakMap<AnalyticsDb, ReportGate>()
  return {
    gate: (analytics) => gates.get(analytics),
    admission: async ({ userId, analytics, policies, metrics }) => {
      let gate = gates.get(analytics)
      if (!gate) {
        gate = new ReportGate(analytics.poolMax, metrics)
        gates.set(analytics, gate)
      }
      return gate.acquire(userId, await policies.get<number>('report_statement_timeout_ms'))
    },
  }
}

// Export reportu (ADR-193) drží celý výsledek a zapisovaný soubor v paměti podu, proto v podu běží nejvýš jeden export
// naráz a další čeká stejně dlouho jako vyhodnocení, pak 429. Paměť podu tak omezuje jeden export, ne jejich počet.
// Pak export prochází i branou poolu reportů jako každé vyhodnocení. Jde o vlastnost podu, ne obchodní pravidlo.
export const EXPORT_SLOTS = 1

export function exportAdmission(report: Admission): Admission {
  const gates = new WeakMap<AnalyticsDb, ReportGate>()
  return async (input) => {
    let gate = gates.get(input.analytics)
    if (!gate) {
      gate = new ReportGate(EXPORT_SLOTS)
      gates.set(input.analytics, gate)
    }
    const releaseExport = await gate.acquire(input.userId, await input.policies.get<number>('report_statement_timeout_ms'))
    try {
      const releaseReport = await report(input)
      return () => {
        releaseReport()
        releaseExport()
      }
    } catch (err) {
      releaseExport()
      throw err
    }
  }
}
