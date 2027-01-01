import { sql } from 'kysely'
import type { TenantKeys } from '../../platform/crypto.js'
import { withTenant, type Db, type TenantTx } from '../../platform/db.js'
import { escapeHtml, page, pageHeaders } from '../../platform/html.js'
import type { Localization } from '../../platform/i18n.js'
import type { Metrics } from '../../platform/metrics.js'
import type { HandlerResult, ModuleDefinition, PublicContext } from '../../platform/modules.js'
import type { PolicyReader } from '../../platform/policies.js'
import { msg } from '../../platform/problem.js'
import { enqueue } from '../../platform/queue.js'
import type { QuotaBackend } from '../../platform/quota.js'
import type { SegmentFieldProvider } from '../../platform/segment-sql.js'
import type { ConsentPort } from '../consent/index.js'
import type { SegmentsPort } from '../segments/index.js'
import { blockListOf, classify, type Signal } from './classify.js'

// Měření otevření a kliků (ADR-227 bod 5, ADR-292 až ADR-297). Měří se jen zpráva příjemce se souhlasem s měřením
// v okamžiku složení: composer modulu, který zprávu skládá, si vyžádá přístroj (begin), vykreslovač přes něj přepíše
// odkazy obsahu na osobní přesměrování a doplní se pixel. Šablona měřicí prvky nikdy nenese. Tokeny v adrese nesou
// jen id zprávy a pořadí odkazu, cíl se bere z odkazu uloženého při složení. Adresa, IP ani user agent se neukládají.

export type Instrumenter = {
  // Přepis odkazu obsahu na přesměrování s tokenem. Jen https, mailto a tel zůstávají beze změny.
  rewriteLink(href: string, linkId: string): string
  // Uloží měřenou zprávu s cíli odkazů a doplní pixel do HTML. Volá se v transakci složení zprávy.
  finish(rendered: { html: string; text: string }): Promise<{ html: string; text: string }>
}

export type Engagement = {
  measured: number
  opens: { unique: number; total: number; machine: number }
  clicks: { unique: number; total: number; suspected_bot: number }
}

// Lidská událost měření pro skórování (ADR-310). settleAfter je okamžik, po kterém se označení události už nezmění
// (okno hromadného klikání skeneru), teprve pak smí příjemce událost použít.
export type HumanEvent = { eventId: string; subscriberId: string; type: 'open' | 'click'; occurredAt: Date; settleAfter: Date }
export type EventInfo = { subscriberId: string; type: 'open' | 'click'; classification: string; host: string | null; occurredAt: Date }

export type TrackingPort = {
  // Volitelný port posluchačů lidských událostí v transakci zápisu události (skórování, ADR-310).
  onHumanEvent(listener: (tx: TenantTx, event: HumanEvent) => Promise<void>): void
  // Aktuální označení události a host cíle odkazu u kliku, null když událost už neexistuje (odvolání, výmaz, uchování).
  eventInfo(tx: TenantTx, eventId: string): Promise<EventInfo | null>
  // Přístroj pro složení zprávy, nebo null, když příjemce souhlas s měřením nemá. Bez něj zpráva jde beze změny.
  begin(tx: TenantTx, input: { messageId: string; subscriberId: string; kind: string; refId: string }): Promise<Instrumenter | null>
  // Počty otevření a kliků zpráv daného druhu a odkazu, strojové události zvlášť (přehled kampaně, ADR-297).
  engagement(tx: TenantTx, kind: string, refId: string): Promise<Engagement>
  // Výmaz: události odběratelů se smažou a zprávy odpojí, do souhrnu jdou jen počty bez identifikátorů (ADR-295).
  eraseFor(tx: TenantTx, subscriberIds: string[]): Promise<number>
  // Zpráva složená s měřením nakonec neodešla (potlačení, selhání, zrušení): záznam měření se smaže, aby se nepočítala
  // mezi měřené zprávy. Volá composer z vyrovnání výsledku brány odesílání.
  discard(tx: TenantTx, messageId: string): Promise<void>
}

export type TrackingDeps = {
  db: Db
  keys: TenantKeys
  policies: PolicyReader
  localization: Localization
  quota: QuotaBackend
  metrics: Metrics | null
  publicBaseUrl: string
  consent: ConsentPort
  segments: SegmentsPort
  log?: (message: string, fields?: Record<string, unknown>) => void
}

// Průhledný GIF 1×1.
const PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
const NO_STORE = { 'Cache-Control': 'no-store, private', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' }
const MAX_LINKS = 1000
const BATCH = 500
const iso = (d: Date | null) => (d ? d.toISOString() : null)

export function trackingModule(deps: TrackingDeps): { module: ModuleDefinition; port: TrackingPort } {
  const log = deps.log ?? (() => {})
  const policy = <T>(tx: TenantTx, key: string) => deps.policies.get<T>(tx, key)

  // Souhrn zpráv do počtů na kampaň, smazání jejich událostí a odpojení od odběratele. Zprávy musí být zamčené volajícím.
  async function summarize(tx: TenantTx, messageIds: string[]): Promise<number> {
    if (!messageIds.length) return 0
    await sql`
      WITH per_message AS (
        SELECT m.kind, m.ref_id, m.message_id,
               count(e.id) FILTER (WHERE e.type = 'open' AND e.classification = 'human') AS oh,
               count(e.id) FILTER (WHERE e.type = 'open' AND e.classification = 'machine') AS om,
               count(e.id) FILTER (WHERE e.type = 'click' AND e.classification = 'human') AS ch,
               count(e.id) FILTER (WHERE e.type = 'click' AND e.classification = 'suspected_bot') AS cb
          FROM tracking.messages m LEFT JOIN tracking.events e ON e.message_id = m.message_id
         WHERE m.message_id = ANY(${messageIds}::uuid[]) AND m.summarized_at IS NULL
         GROUP BY m.kind, m.ref_id, m.message_id)
      INSERT INTO tracking.summaries (tenant_id, kind, ref_id, messages, opens_total, opens_unique, opens_machine, clicks_total, clicks_unique, clicks_suspected_bot, updated_at)
      SELECT ${tx.tenantId}::uuid, kind, ref_id, count(*), sum(oh), count(*) FILTER (WHERE oh > 0), sum(om), sum(ch), count(*) FILTER (WHERE ch > 0), sum(cb), now()
        FROM per_message GROUP BY kind, ref_id
      ON CONFLICT (tenant_id, kind, ref_id) DO UPDATE SET
        messages = tracking.summaries.messages + excluded.messages,
        opens_total = tracking.summaries.opens_total + excluded.opens_total,
        opens_unique = tracking.summaries.opens_unique + excluded.opens_unique,
        opens_machine = tracking.summaries.opens_machine + excluded.opens_machine,
        clicks_total = tracking.summaries.clicks_total + excluded.clicks_total,
        clicks_unique = tracking.summaries.clicks_unique + excluded.clicks_unique,
        clicks_suspected_bot = tracking.summaries.clicks_suspected_bot + excluded.clicks_suspected_bot,
        updated_at = now()`.execute(tx)
    await tx.deleteFrom('tracking.events').where('message_id', 'in', messageIds).execute()
    const r = await tx.updateTable('tracking.messages').set({ subscriber_id: null, summarized_at: new Date() }).where('message_id', 'in', messageIds).where('summarized_at', 'is', null).executeTakeFirst()
    return Number(r.numUpdatedRows)
  }

  // Odpojení zpráv odběratelů (odvolání souhlasu s měřením, výmaz). Zámek bez přeskočení, aby žádná zpráva nezůstala.
  async function detach(tx: TenantTx, subscriberIds: string[]): Promise<number> {
    if (!subscriberIds.length) return 0
    const rows = await sql<{ message_id: string }>`
      SELECT message_id FROM tracking.messages WHERE subscriber_id = ANY(${subscriberIds}::uuid[]) AND summarized_at IS NULL ORDER BY message_id FOR UPDATE`.execute(tx)
    const n = await summarize(tx, rows.rows.map((r) => r.message_id))
    // Události bez připojené zprávy vzniknout nemají, smažou se i tak, aby výmaz nic nenechal.
    await tx.deleteFrom('tracking.events').where('subscriber_id', 'in', subscriberIds).execute()
    if (n) deps.metrics?.trackingDetached.inc({}, n)
    return n
  }

  // Po archivaci účelu měření: odběratelé bez jiného uděleného účelu měření se odpojí po dávkách workerem.
  async function reconcile(item: { tenantId: string; payload: Record<string, unknown> }) {
    let after = String(item.payload.after ?? '00000000-0000-0000-0000-000000000000')
    for (let round = 0; round < 20; round++) {
      const done = await withTenant(deps.db, item.tenantId, async (tx) => {
        const subs = await sql<{ subscriber_id: string }>`
          SELECT DISTINCT subscriber_id FROM tracking.messages WHERE subscriber_id IS NOT NULL AND subscriber_id > ${after}::uuid ORDER BY subscriber_id LIMIT ${BATCH}`.execute(tx)
        const ids = subs.rows.map((r) => r.subscriber_id)
        const lost: string[] = []
        for (const id of ids) if (!(await deps.consent.mayTrack(tx, id))) lost.push(id)
        await detach(tx, lost)
        if (ids.length < BATCH) return true
        after = ids.at(-1)!
        return false
      })
      if (done) return 'done' as const
    }
    // Zbytek dokončí další zpráva, aby jedna položka fronty neběžela neomezeně dlouho.
    await withTenant(deps.db, item.tenantId, (tx) => enqueue(tx, 'tracking.reconcile', { after }))
    return 'done' as const
  }

  deps.consent.onTrackingConsentEnded(async (tx, target) => {
    if ('all' in target) {
      await enqueue(tx, 'tracking.reconcile', {})
      return
    }
    if (!(await deps.consent.mayTrack(tx, target.subscriberId))) await detach(tx, [target.subscriberId])
  })

  const engagementProvider: SegmentFieldProvider = {
    group: 'engagement',
    async fields() {
      return [
        { key: 'clicks_30d', type: 'number', group: 'engagement', label: null, personal: false },
        { key: 'last_click_at', type: 'datetime', group: 'engagement', label: null, personal: false },
        { key: 'last_open_at', type: 'datetime', group: 'engagement', label: null, personal: false },
      ]
    },
    // Jen lidské události. Odběratel bez souhlasu s měřením události nemá (odvolání je smaže), pole jsou prázdná a 0.
    valueSql(field, row) {
      if (field.key === 'clicks_30d') return sql`to_jsonb((SELECT count(*) FROM tracking.events e WHERE e.subscriber_id = ${row.id} AND e.type = 'click' AND e.classification = 'human' AND e.occurred_at >= now() - interval '30 days'))`
      if (field.key === 'last_click_at') return sql`to_jsonb((SELECT date_trunc('milliseconds', max(e.occurred_at)) FROM tracking.events e WHERE e.subscriber_id = ${row.id} AND e.type = 'click' AND e.classification = 'human'))`
      if (field.key === 'last_open_at') return sql`to_jsonb((SELECT date_trunc('milliseconds', max(e.occurred_at)) FROM tracking.events e WHERE e.subscriber_id = ${row.id} AND e.type = 'open' AND e.classification = 'human'))`
      return sql`NULL::jsonb`
    },
    async values(tx, subscribers) {
      const out = new Map<string, Record<string, unknown>>(subscribers.map((x) => [x.id, { clicks_30d: 0, last_click_at: null, last_open_at: null }]))
      if (!subscribers.length) return out
      const rows = await sql<{ subscriber_id: string; clicks: number; last_click: Date | null; last_open: Date | null }>`
        SELECT subscriber_id,
               count(*) FILTER (WHERE type = 'click' AND occurred_at >= now() - interval '30 days')::int AS clicks,
               date_trunc('milliseconds', max(occurred_at) FILTER (WHERE type = 'click')) AS last_click,
               date_trunc('milliseconds', max(occurred_at) FILTER (WHERE type = 'open')) AS last_open
          FROM tracking.events WHERE classification = 'human' AND subscriber_id = ANY(${subscribers.map((x) => x.id)}::uuid[]) GROUP BY subscriber_id`.execute(tx)
      for (const r of rows.rows) out.set(r.subscriber_id, { clicks_30d: r.clicks, last_click_at: iso(r.last_click), last_open_at: iso(r.last_open) })
      return out
    },
  }
  deps.segments.registerProvider(engagementProvider)

  const humanListeners: ((tx: TenantTx, event: HumanEvent) => Promise<void>)[] = []

  const port: TrackingPort = {
    onHumanEvent(listener) {
      humanListeners.push(listener)
    },
    async eventInfo(tx, eventId) {
      const e = await tx.selectFrom('tracking.events').select(['subscriber_id', 'type', 'classification', 'message_id', 'link_idx', 'occurred_at']).where('id', '=', eventId).executeTakeFirst()
      if (!e) return null
      let host: string | null = null
      if (e.type === 'click' && e.link_idx !== null) {
        const link = await tx.selectFrom('tracking.links').select('url').where('message_id', '=', e.message_id).where('idx', '=', e.link_idx).executeTakeFirst()
        if (link) {
          try {
            host = new URL(link.url).hostname.toLowerCase()
          } catch {
            host = null
          }
        }
      }
      return { subscriberId: e.subscriber_id, type: e.type as 'open' | 'click', classification: e.classification, host, occurredAt: e.occurred_at }
    },
    async begin(tx, input) {
      if (!(await deps.consent.mayTrack(tx, input.subscriberId))) return null
      const links: { idx: number; linkId: string; url: string }[] = []
      return {
        rewriteLink(href, linkId) {
          if (!href.startsWith('https://') || href.length > 2000 || links.length >= MAX_LINKS) return href
          const idx = links.length + 1
          links.push({ idx, linkId: linkId.slice(0, 100), url: href })
          return `${deps.publicBaseUrl}/v1/public/t/c/${deps.keys.trackingToken(tx.tenantId, 'click', input.messageId, idx)}`
        },
        async finish(rendered) {
          await tx.insertInto('tracking.messages').values({ tenant_id: tx.tenantId, message_id: input.messageId, subscriber_id: input.subscriberId, kind: input.kind, ref_id: input.refId, composed_at: new Date(), summarized_at: null }).onConflict((oc) => oc.columns(['tenant_id', 'message_id']).doNothing()).execute()
          if (links.length) {
            await tx
              .insertInto('tracking.links')
              .values(links.map((l) => ({ tenant_id: tx.tenantId, message_id: input.messageId, idx: l.idx, link_id: l.linkId, url: l.url })))
              .onConflict((oc) => oc.columns(['tenant_id', 'message_id', 'idx']).doUpdateSet((eb) => ({ link_id: eb.ref('excluded.link_id'), url: eb.ref('excluded.url') })))
              .execute()
          }
          const src = `${deps.publicBaseUrl}/v1/public/t/o/${deps.keys.trackingToken(tx.tenantId, 'open', input.messageId)}`
          // Pixel na konci těla, s prázdným alt a skrytý čtečkám, aby nerušil přístupnost zprávy.
          const img = `<img src="${escapeHtml(src)}" width="1" height="1" alt="" aria-hidden="true" style="display:block;width:1px;height:1px;border:0">`
          const at = rendered.html.lastIndexOf('</body>')
          const html = at >= 0 ? `${rendered.html.slice(0, at)}${img}\n${rendered.html.slice(at)}` : `${rendered.html}${img}\n`
          deps.metrics?.trackingInstrumented.inc({ kind: input.kind })
          return { html, text: rendered.text }
        },
      }
    },
    async engagement(tx, kind, refId) {
      const live = (
        await sql<{ measured: number; ot: number; ou: number; om: number; ct: number; cu: number; cb: number }>`
          WITH per_message AS (
            SELECT m.message_id,
                   count(e.id) FILTER (WHERE e.type = 'open' AND e.classification = 'human') AS oh,
                   count(e.id) FILTER (WHERE e.type = 'open' AND e.classification = 'machine') AS om,
                   count(e.id) FILTER (WHERE e.type = 'click' AND e.classification = 'human') AS ch,
                   count(e.id) FILTER (WHERE e.type = 'click' AND e.classification = 'suspected_bot') AS cb
              FROM tracking.messages m LEFT JOIN tracking.events e ON e.message_id = m.message_id
             WHERE m.kind = ${kind} AND m.ref_id = ${refId}::uuid AND m.summarized_at IS NULL
             GROUP BY m.message_id)
          SELECT count(*)::int AS measured, coalesce(sum(oh), 0)::int AS ot, (count(*) FILTER (WHERE oh > 0))::int AS ou, coalesce(sum(om), 0)::int AS om,
                 coalesce(sum(ch), 0)::int AS ct, (count(*) FILTER (WHERE ch > 0))::int AS cu, coalesce(sum(cb), 0)::int AS cb
            FROM per_message`.execute(tx)
      ).rows[0]!
      const s = await tx.selectFrom('tracking.summaries').selectAll().where('kind', '=', kind).where('ref_id', '=', refId).executeTakeFirst()
      return {
        measured: live.measured + (s?.messages ?? 0),
        opens: { unique: live.ou + (s?.opens_unique ?? 0), total: live.ot + (s?.opens_total ?? 0), machine: live.om + (s?.opens_machine ?? 0) },
        clicks: { unique: live.cu + (s?.clicks_unique ?? 0), total: live.ct + (s?.clicks_total ?? 0), suspected_bot: live.cb + (s?.clicks_suspected_bot ?? 0) },
      }
    },
    eraseFor: (tx, subscriberIds) => detach(tx, subscriberIds),
    async discard(tx, messageId) {
      await tx.deleteFrom('tracking.messages').where('message_id', '=', messageId).where('summarized_at', 'is', null).execute()
    },
  }

  // Zápis události v transakci tenanta. Přesměrování ani pixel na výsledku nezávisí: chyba zápisu jen přeskočí událost.
  async function record(ctx: PublicContext, tenantId: string, messageId: string, type: 'open' | 'click', linkIdx: number | null, method: 'GET' | 'HEAD'): Promise<string> {
    return withTenant(deps.db, tenantId, async (tx) => {
      const m = await tx.selectFrom('tracking.messages').select(['subscriber_id', 'composed_at']).where('message_id', '=', messageId).forUpdate().executeTakeFirst()
      if (!m || !m.subscriber_id) return 'detached'
      const retention = await policy<number>(tx, 'tracking_events_retention_days')
      if (m.composed_at.getTime() < Date.now() - retention * 86_400_000) return 'expired'
      // Kvóta na klíč z IP chrání databázi před zahlcením. Nad kvótu se událost nezapíše, odkaz i pixel fungují dál.
      const perMinute = await policy<number>(tx, 'tracking_quota_per_ip_per_minute')
      const q = await deps.quota.take(`trk:${tenantId}:${deps.keys.ipKey(tenantId, ctx.ip)}`, perMinute, perMinute)
      if (!q.allowed) return 'rate_limited'
      // Odvolaný souhlas nebo archivovaný účel: token už nic nezapíše (ADR-295).
      if (!(await deps.consent.mayTrack(tx, m.subscriber_id))) return 'no_consent'
      const rules = {
        windowSeconds: await policy<number>(tx, 'tracking_scanner_window_seconds'),
        userAgentTokens: await policy<string[]>(tx, 'tracking_scanner_user_agent_tokens'),
        appleProxy: blockListOf(await policy<string[]>(tx, 'tracking_apple_proxy_cidrs')),
      }
      const c = classify({ type, method, ip: ctx.ip, userAgent: ctx.headers['user-agent'], headers: ctx.headers, secondsSinceComposed: (Date.now() - m.composed_at.getTime()) / 1000 }, rules)
      const occurredAt = new Date()
      const inserted = await tx.insertInto('tracking.events').values({ tenant_id: tenantId, message_id: messageId, subscriber_id: m.subscriber_id, type, link_idx: linkIdx, classification: c.classification, signals: c.signals, occurred_at: occurredAt }).returning('id').executeTakeFirstOrThrow()
      deps.metrics?.trackingEvents.inc({ type, classification: c.classification })
      for (const s of c.signals) deps.metrics?.trackingSignals.inc({ type, signal: s })
      if (type === 'click') {
        // Skener otevře víc odkazů téže zprávy během pár sekund, člověk se mezi kliky musí vrátit do zprávy. Kliky v okně
        // se zpětně označí, i ty, které samy žádný signál neměly.
        const [burstLinks, burstSeconds] = [await policy<number>(tx, 'tracking_scanner_burst_links'), await policy<number>(tx, 'tracking_scanner_burst_seconds')]
        const since = new Date(Date.now() - burstSeconds * 1000)
        const distinct = await tx.selectFrom('tracking.events').select((eb) => eb.fn.count<string>('link_idx').distinct().as('n')).where('message_id', '=', messageId).where('type', '=', 'click').where('occurred_at', '>=', since).executeTakeFirstOrThrow()
        if (Number(distinct.n) >= burstLinks) {
          const burst: Signal = 'scanner_burst'
          const r = await sql`UPDATE tracking.events SET classification = 'suspected_bot', signals = array_append(signals, ${burst})
                               WHERE message_id = ${messageId}::uuid AND type = 'click' AND occurred_at >= ${since} AND NOT (${burst} = ANY(signals))`.execute(tx)
          if (Number(r.numAffectedRows ?? 0)) deps.metrics?.trackingSignals.inc({ type, signal: burst }, Number(r.numAffectedRows))
        }
      }
      // Posluchači dostanou jen lidskou událost a použijí ji až po okně hromadného klikání, kdy se označení už nezmění.
      if (c.classification === 'human' && humanListeners.length) {
        const burstSeconds = await policy<number>(tx, 'tracking_scanner_burst_seconds')
        const event: HumanEvent = { eventId: inserted.id, subscriberId: m.subscriber_id, type, occurredAt, settleAfter: new Date(occurredAt.getTime() + (burstSeconds + 5) * 1000) }
        for (const l of humanListeners) await l(tx, event)
      }
      return 'recorded'
    })
  }

  const safeRecord = async (...args: Parameters<typeof record>) => {
    try {
      const outcome = await record(...args)
      if (outcome !== 'recorded') deps.metrics?.trackingSkipped.inc({ type: args[3], reason: outcome })
    } catch (e) {
      deps.metrics?.trackingSkipped.inc({ type: args[3], reason: 'error' })
      log('zápis události měření selhal', { err_type: (e as Error).name, type: args[3] })
    }
  }

  const pixel = (): HandlerResult => ({ status: 200, body: PIXEL, type: 'image/gif', headers: NO_STORE })

  // Stránka pro neplatný nebo vypršený odkaz. Neprozradí, zda token existoval, a nikam nepřesměruje.
  const linkPage = (ctx: PublicContext, status: number, reason: string): HandlerResult => {
    deps.metrics?.trackingRejected.inc({ reason })
    const locale = deps.localization.negotiate(ctx.acceptLanguage)
    const t = deps.localization.translator(locale)
    return { status, type: 'text/html; charset=utf-8', headers: { ...pageHeaders(), 'Content-Language': locale }, body: page({ lang: locale, title: t(msg('public.tracking.link_title')), body: `<p class="status" role="status">${escapeHtml(t(msg(status === 410 ? 'public.tracking.link_expired' : 'public.tracking.link_invalid')))}</p>` }) }
  }

  async function click(ctx: PublicContext, method: 'GET' | 'HEAD'): Promise<HandlerResult> {
    const parsed = deps.keys.parseTrackingToken(String(ctx.params.token ?? ''))
    if (!parsed || parsed.kind !== 'click' || parsed.linkIndex === null) return linkPage(ctx, 404, 'invalid_token')
    const link = await withTenant(deps.db, parsed.tenantId, (tx) => tx.selectFrom('tracking.links').select('url').where('message_id', '=', parsed.messageId).where('idx', '=', parsed.linkIndex!).executeTakeFirst())
    // Podepsaný token bez uloženého cíle: zpráva už prošla uchováním odkazů. Cíl z adresy se nikdy nepoužije (ADR-293).
    if (!link) return linkPage(ctx, 410, 'expired')
    if (!link.url.startsWith('https://')) return linkPage(ctx, 404, 'invalid_target')
    await safeRecord(ctx, parsed.tenantId, parsed.messageId, 'click', parsed.linkIndex, method)
    return { status: 302, headers: { ...NO_STORE, Location: link.url } }
  }

  // Úklid podle uchování: zprávy starší než tracking_events_retention_days se shrnou a odpojí, shrnuté zprávy starší
  // než tracking_link_retention_days se smažou i s cíli odkazů (ADR-296).
  async function retention(tenantId: string) {
    for (let round = 0; round < 20; round++) {
      const n = await withTenant(deps.db, tenantId, async (tx) => {
        const days = await policy<number>(tx, 'tracking_events_retention_days')
        const ids = await sql<{ message_id: string }>`
          SELECT message_id FROM tracking.messages WHERE summarized_at IS NULL AND composed_at < now() - make_interval(days => ${days})
           ORDER BY composed_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED`.execute(tx)
        const done = await summarize(tx, ids.rows.map((r) => r.message_id))
        if (done) deps.metrics?.trackingRetention.inc({ action: 'summarized' }, done)
        return ids.rows.length
      })
      if (n < BATCH) break
    }
    for (let round = 0; round < 20; round++) {
      const n = await withTenant(deps.db, tenantId, async (tx) => {
        const [events, links] = [await policy<number>(tx, 'tracking_events_retention_days'), await policy<number>(tx, 'tracking_link_retention_days')]
        const r = await sql`
          WITH picked AS MATERIALIZED (
            SELECT tenant_id, message_id FROM tracking.messages
             WHERE summarized_at IS NOT NULL AND composed_at < now() - make_interval(days => ${Math.max(events, links)})
             ORDER BY composed_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
          DELETE FROM tracking.messages m USING picked WHERE m.tenant_id = picked.tenant_id AND m.message_id = picked.message_id`.execute(tx)
        const deleted = Number(r.numAffectedRows ?? 0)
        if (deleted) deps.metrics?.trackingRetention.inc({ action: 'deleted' }, deleted)
        return deleted
      })
      if (n < BATCH) break
    }
  }

  return {
    port,
    module: {
      id: 'tracking',
      category: 'domain',
      dependsOn: ['tenants', 'consent', 'segments'],
      schema: 'tracking',
      publicOperations: {
        async trackOpen(ctx) {
          const parsed = deps.keys.parseTrackingToken(String(ctx.params.token ?? ''))
          // Neplatný token dostane stejný obrázek, aby pixel nesloužil k ověřování tokenů.
          if (!parsed || parsed.kind !== 'open') {
            deps.metrics?.trackingRejected.inc({ reason: 'invalid_token' })
            return pixel()
          }
          await safeRecord(ctx, parsed.tenantId, parsed.messageId, 'open', null, 'GET')
          return pixel()
        },
        trackClick: (ctx) => click(ctx, 'GET'),
        trackClickHead: (ctx) => click(ctx, 'HEAD'),
      },
      outboxHandlers: { 'tracking.reconcile': reconcile },
      jobs: [{ name: 'tracking.retention', intervalSeconds: async () => 3600, run: retention }],
    },
  }
}
