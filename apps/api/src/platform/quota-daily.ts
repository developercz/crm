import { sql } from 'kysely'
import type { Db, Tx } from './db.js'
import type { PolicyReader } from './policies.js'
import { writeAudit } from './audit.js'
import { problems } from './problem.js'

// Denní čítače kvót v Postgresu (ADR-163). Denní strop chrání před vytěžením dat, proto nesmí zaniknout s restartem
// Redisu ani během jeho výpadku. Čítač se zvyšuje v transakci operace, takže rollback ho vrátí a opakování s klíčem
// idempotence ho nezdvojí. Den je kalendářní den v pásmu politiky company_timezone (ADR-69), změna pásma platí
// od dalšího zvýšení a starý den se nepřepočítává.

// Dny starší než tato lhůta maže platform.housekeeping, aby šel porovnat stejný den loňského roku. Technická konstanta.
export const QUOTA_DAILY_RETENTION_DAYS = 400

export type DailyLimited = { allowed: false; key: string; subject: string; day: string; retryAfterSeconds: number }
export type DailyResult = { allowed: true; count: number } | DailyLimited

// Posun pásma vůči UTC v milisekundách v daném okamžiku.
function offsetMs(at: Date, timeZone: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  )
  const local = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second))
  return local - Math.floor(at.getTime() / 1000) * 1000
}

// Kalendářní den v pásmu a počet celých sekund do příští půlnoci v tomto pásmu, nejméně 1. Půlnoc se hledá podle
// posunu pásma v okamžiku půlnoci, takže den přechodu na letní nebo zimní čas má správně 23 nebo 25 hodin.
export function dayAndSecondsToMidnight(timeZone: string, now: Date = new Date()): { day: string; seconds: number } {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
  const [y, m, d] = day.split('-').map(Number) as [number, number, number]
  const midnightLocal = Date.UTC(y, m - 1, d + 1)
  let midnight = midnightLocal - offsetMs(new Date(midnightLocal), timeZone)
  midnight = midnightLocal - offsetMs(new Date(midnight), timeZone)
  return { day, seconds: Math.max(1, Math.ceil((midnight - now.getTime()) / 1000)) }
}

export type DailyQuotaMetrics = { quotaDailyLimited(quota: string): void }

export class DailyQuota {
  constructor(private readonly deps: { db: Db; policies: PolicyReader; metrics?: DailyQuotaMetrics }) {}

  // Atomické zvýšení se stropem v transakci volajícího: vložení, nebo přičtení jen tehdy, když nový součet strop
  // nepřekročí. Kontrola a zvýšení jsou jeden příkaz, souběžná transakce čeká na zámku řádku.
  async consume(tx: Tx, q: { key: string; subject: string; limit: number; cost?: number }): Promise<DailyResult> {
    const cost = q.cost ?? 1
    const { day, seconds } = dayAndSecondsToMidnight(await this.deps.policies.get<string>('company_timezone'))
    const limited: DailyLimited = { allowed: false, key: q.key, subject: q.subject, day, retryAfterSeconds: seconds }
    if (cost > q.limit) return limited
    const row = await sql<{ count: string }>`
      INSERT INTO platform.quota_daily_usage AS u (quota_key, subject, day, count, updated_at)
      VALUES (${q.key}, ${q.subject}, ${day}::date, ${cost}, now())
      ON CONFLICT (quota_key, subject, day) DO UPDATE SET count = u.count + EXCLUDED.count, updated_at = now()
        WHERE u.count + EXCLUDED.count <= ${q.limit}
      RETURNING count`.execute(tx)
    return row.rows[0] ? { allowed: true, count: Number(row.rows[0].count) } : limited
  }

  // Zvýšení ve vlastní krátké transakci mimo transakci operace. Pro operace bez klíče idempotence, které nic nemění,
  // například export reportu (ADR-193): čítač nedrží zámek řádku po celou dobu vyhodnocení a odmítnutí jde zapsat hned,
  // protože řádek čítače nezamyká transakce operace. Počítá se pokus, chyba po zvýšení čítač nevrátí.
  async consumeOwn(q: { key: string; subject: string; limit: number; cost?: number }): Promise<DailyResult> {
    return this.deps.db.transaction().execute((tx) => this.consume(tx, q))
  }

  // Odmítnutí stropem po skončení transakce operace. První odmítnutí v daném dni se zapíše do auditu jako
  // quota.daily_exceeded s operací a id korelace, další už ne, aby audit nezahltil ten, kdo zahlcuje (ADR-163).
  // Zápis běží mimo transakci operace, protože ta odpověď 429 vrátí zpět. Vždy skončí výjimkou 429 s Retry-After
  // do půlnoci v pásmu firmy.
  async reject(r: DailyLimited, ctx: { actorId: string; operationId: string; correlationId: string }): Promise<never> {
    this.deps.metrics?.quotaDailyLimited(r.key)
    const first = await sql<{ day: string }>`
      INSERT INTO platform.quota_daily_usage AS u (quota_key, subject, day, count, limited_at, updated_at)
      VALUES (${r.key}, ${r.subject}, ${r.day}::date, 0, now(), now())
      ON CONFLICT (quota_key, subject, day) DO UPDATE SET limited_at = now(), updated_at = now() WHERE u.limited_at IS NULL
      RETURNING day`.execute(this.deps.db)
    if (first.rows.length) {
      await writeAudit(this.deps.db, {
        actorType: 'user',
        actorId: ctx.actorId,
        action: 'quota.daily_exceeded',
        outcome: 'denied',
        entityType: 'operation',
        entityId: ctx.operationId,
        changedFields: [r.key],
        correlationId: ctx.correlationId,
      })
    }
    throw problems.rateLimited(r.retryAfterSeconds)
  }

  // Přičtení denní spotřeby bez stropu, například odchozích volání po dávkách (zadání kvót 3.4).
  async add(entries: { key: string; subject: string; count: number }[]): Promise<void> {
    if (!entries.length) return
    const { day } = dayAndSecondsToMidnight(await this.deps.policies.get<string>('company_timezone'))
    await this.deps.db
      .insertInto('platform.quota_daily_usage')
      .values(entries.map((e) => ({ quota_key: e.key, subject: e.subject, day, count: String(e.count) })))
      .onConflict((oc) => oc.columns(['quota_key', 'subject', 'day']).doUpdateSet({ count: sql`platform.quota_daily_usage.count + EXCLUDED.count`, updated_at: sql`now()` }))
      .execute()
  }

  // Spotřeba jednoho klíče a subjektu za posledních days dnů v pásmu firmy, nejnovější první, dny bez spotřeby s nulou.
  // Například denní požadavky integračního klienta pro přehled spotřeby (ADR-216).
  async history(key: string, subject: string, days: number): Promise<{ day: string; requests: number }[]> {
    const { day } = dayAndSecondsToMidnight(await this.deps.policies.get<string>('company_timezone'))
    const rows = await sql<{ day: string; count: string }>`
      SELECT d::date::text AS day, coalesce(u.count, 0) AS count
      FROM generate_series(${day}::date - (${days}::int - 1), ${day}::date, interval '1 day') d
      LEFT JOIN platform.quota_daily_usage u ON u.quota_key = ${key} AND u.subject = ${subject} AND u.day = d::date
      ORDER BY d DESC`.execute(this.deps.db)
    return rows.rows.map((r) => ({ day: r.day, requests: Number(r.count) }))
  }

  // Dnešní spotřeba podle klíče kvóty se zadaným prefixem, například out: pro metriku crm_outbound_daily_usage.
  async today(prefix: string): Promise<Map<string, number>> {
    const { day } = dayAndSecondsToMidnight(await this.deps.policies.get<string>('company_timezone'))
    const rows = await this.deps.db
      .selectFrom('platform.quota_daily_usage')
      .select(['quota_key', sql<string>`sum(count)`.as('total')])
      .where('day', '=', day)
      .where('quota_key', 'like', `${prefix}%`)
      .groupBy('quota_key')
      .execute()
    return new Map(rows.map((r) => [r.quota_key, Number(r.total)]))
  }
}

// Dnešní spotřeba odchozích volání podle systému z Postgresu pro metriku crm_outbound_daily_usage (zadání kvót 3.9).
// Každý pod hlásí stejný součet, pravidla berou max.
export async function outboundUsageLines(daily: DailyQuota): Promise<string[]> {
  const usage = await daily.today('out:')
  return [
    '# HELP crm_outbound_daily_usage Dnešní počet odchozích volání podle systému v pásmu company_timezone',
    '# TYPE crm_outbound_daily_usage gauge',
    ...[...usage].sort(([a], [b]) => a.localeCompare(b)).map(([key, n]) => `crm_outbound_daily_usage{system="${key.slice(4)}"} ${n}`),
  ]
}

// Úklid starých dnů v platform.housekeeping.
export async function purgeQuotaDaily(tx: Tx): Promise<number> {
  const r = await sql`DELETE FROM platform.quota_daily_usage WHERE day < current_date - ${QUOTA_DAILY_RETENTION_DAYS}::int`.execute(tx)
  return Number(r.numAffectedRows ?? 0n)
}
