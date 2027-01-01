import { sql } from 'kysely'
import { activeTenants, withTenant, type Db } from '../../platform/db.js'
import type { GaugeSpec } from '../../platform/metrics.js'
import type { PolicyReader } from '../../platform/policies.js'
import type { TenantsPort } from '../tenants/index.js'
import { todaysBulkLimit } from './reputation.js'

// Ukazatele brány odesílání pro Prometheus bez štítku tenanta a bez adres (ADR-161, ADR-279, ADR-321). Hodnota je souhrn
// nebo nejhorší hodnota přes tenanty, detail tenanta ukáže GET /v1/delivery/status.
type Sample = { labels: Record<string, string>; value: number }

const dayIn = (timeZone: string) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())

export function deliveryGauges(db: Db, policies: PolicyReader, tenants: TenantsPort): GaugeSpec[] {
  const perTenant = async <T>(fn: (tenantId: string) => Promise<T>) => {
    const out: T[] = []
    for (const t of await activeTenants(db)) out.push(await fn(t))
    return out
  }
  return [
    {
      name: 'marketing_delivery_queue_messages',
      help: 'Zprávy ve frontě brány odesílání podle proudu a stavu (queued, sending, uncertain)',
      labels: ['stream', 'status'],
      read: async () => {
        const sums = new Map<string, number>()
        for (const rows of await perTenant((t) => withTenant(db, t, async (tx) => (await sql<{ stream: string; status: string; n: number }>`SELECT stream, status, count(*)::int AS n FROM delivery.outgoing WHERE status IN ('queued', 'uncertain', 'sending') GROUP BY stream, status`.execute(tx)).rows)))
          for (const r of rows) sums.set(`${r.stream}|${r.status}`, (sums.get(`${r.stream}|${r.status}`) ?? 0) + r.n)
        const out: Sample[] = []
        for (const stream of ['transactional', 'bulk']) for (const status of ['queued', 'sending', 'uncertain']) out.push({ labels: { stream, status }, value: sums.get(`${stream}|${status}`) ?? 0 })
        return out
      },
    },
    {
      name: 'marketing_delivery_queue_oldest_seconds',
      help: 'Stáří nejstarší splatné zprávy ve frontě podle proudu',
      labels: ['stream'],
      read: async () => {
        const max = new Map<string, number>()
        for (const rows of await perTenant((t) => withTenant(db, t, async (tx) => (await sql<{ stream: string; age: number }>`SELECT stream, coalesce(extract(epoch FROM now() - min(available_at)), 0)::float AS age FROM delivery.outgoing WHERE status = 'queued' AND available_at <= now() GROUP BY stream`.execute(tx)).rows)))
          for (const r of rows) max.set(r.stream, Math.max(max.get(r.stream) ?? 0, r.age))
        return ['transactional', 'bulk'].map((stream) => ({ labels: { stream }, value: max.get(stream) ?? 0 }))
      },
    },
    {
      name: 'marketing_delivery_bulk_state',
      help: 'Počet tenantů podle stavu hromadného odesílání (active, slowed, paused)',
      labels: ['state'],
      read: async () => {
        const counts = new Map<string, number>([['active', 0], ['slowed', 0], ['paused', 0]])
        for (const state of await perTenant((t) => withTenant(db, t, async (tx) => (await tx.selectFrom('delivery.warmup').select('state').executeTakeFirst())?.state ?? 'active')))
          counts.set(state, (counts.get(state) ?? 0) + 1)
        return [...counts].map(([state, value]) => ({ labels: { state }, value }))
      },
    },
    {
      name: 'marketing_delivery_reputation_rate',
      help: 'Nejvyšší míra trvalých odrazů a stížností v procentech odeslaných zpráv za okno reputace přes tenanty s dostatečným vzorkem',
      labels: ['kind'],
      read: async () => {
        let bounce = 0
        let complaint = 0
        for (const r of await perTenant((t) => withTenant(db, t, async (tx) => ({ w: await tx.selectFrom('delivery.warmup').select(['bounce_rate', 'complaint_rate', 'sample']).executeTakeFirst(), min: await policies.get<number>(tx, 'reputation_min_sample') })))) {
          const w = r.w
          if (!w || w.sample < r.min) continue
          bounce = Math.max(bounce, Number(w.bounce_rate ?? 0))
          complaint = Math.max(complaint, Number(w.complaint_rate ?? 0))
        }
        return [
          { labels: { kind: 'hard_bounce' }, value: bounce },
          { labels: { kind: 'complaint' }, value: complaint },
        ]
      },
    },
    {
      name: 'marketing_sender_domain_ok',
      help: 'Odesílací domény podle proudu a kontroly (verified, dkim, mail_from), 1 v pořádku, 0 chyba nebo čeká',
      labels: ['stream', 'check'],
      read: async () => {
        // Nejhorší hodnota přes tenanty, jedna řada na proud a kontrolu.
        const min = new Map<string, number>()
        const put = (k: string, v: number) => min.set(k, Math.min(min.get(k) ?? 1, v))
        for (const rows of await perTenant((t) => withTenant(db, t, (tx) => tx.selectFrom('delivery.sender_domains').select(['stream', 'verified', 'dkim', 'mail_from']).execute())))
          for (const r of rows) {
            put(`${r.stream}|verified`, r.verified ? 1 : 0)
            put(`${r.stream}|dkim`, r.dkim === 'verified' ? 1 : 0)
            put(`${r.stream}|mail_from`, r.mail_from === 'verified' ? 1 : 0)
          }
        return [...min].map(([k, value]) => {
          const [stream, check] = k.split('|') as [string, string]
          return { labels: { stream, check }, value }
        })
      },
    },
    {
      name: 'marketing_delivery_warmup',
      help: 'Nahřívání hromadného proudu: nejvyšší den plánu warmup_daily_limits (day) a nejvyšší podíl dnešního stropu vyčerpaný odesláním (usage_ratio, 0 bez stropu) přes tenanty',
      labels: ['measure'],
      read: async () => {
        let day = 0
        let ratio = 0
        for (const r of await perTenant((t) =>
          withTenant(db, t, async (tx) => {
            const today = dayIn((await tenants.info(tx)).timeZone)
            return todaysBulkLimit(tx, today, { limits: await policies.get<number[]>(tx, 'warmup_daily_limits'), slowdownPercent: await policies.get<number>(tx, 'warmup_slowdown_percent') }, { dryRun: true })
          }),
        )) {
          if (r.limit === null) continue
          day = Math.max(day, r.dayIndex)
          ratio = Math.max(ratio, r.limit > 0 ? (r.limit - (r.remaining ?? 0)) / r.limit : 1)
        }
        return [
          { labels: { measure: 'day' }, value: day },
          { labels: { measure: 'usage_ratio' }, value: ratio },
        ]
      },
    },
  ]
}
