import { sql } from 'kysely'
import { writeAudit } from '../../platform/audit.js'
import { normalizeEmail, type TenantKeys } from '../../platform/crypto.js'
import { withTenant, type Db, type TenantTx } from '../../platform/db.js'
import { etag, requireVersion } from '../../platform/http.js'
import type { Localization } from '../../platform/i18n.js'
import type { Journals } from '../../platform/journal.js'
import type { Metrics } from '../../platform/metrics.js'
import type { ApiContext, ModuleDefinition, PublicContext } from '../../platform/modules.js'
import type { PolicyReader } from '../../platform/policies.js'
import { msg, problems, ProblemError } from '../../platform/problem.js'
import type { SegmentFieldDef, SegmentFieldProvider } from '../../platform/segment-sql.js'
import type { QuotaBackend } from '../../platform/quota.js'
import { decodeCursor, encodeCursor } from '../cursor.js'
import type { AudiencePort, CrmType, Subscriber } from '../audience/index.js'
import type { DeliveryPort } from '../delivery/index.js'
import type { TenantsPort } from '../tenants/index.js'
import { confirmPage, messagePage, preferencesPage, type PreferenceItem } from './pages.js'
import { checkTexts, createPurpose, labelOf, loadPurposes, purposeBody, updatePurpose, type Purpose, type PurposeTexts } from './purposes.js'
import { currentStates, stateWriter, type Channel, type State } from './states.js'

// Souhlasy (ADR-227): účely, stav, důkazy, deník souhlasů, double opt-in, centrum preferencí a odhlášení jedním
// kliknutím podle RFC 8058. Odhlášení se zpracuje synchronně v transakci požadavku.

export type { Purpose } from './purposes.js'
export type { State } from './states.js'

export type ConsentEntry = { purposeId: string; purposeKey: string; state: State; purposeVersion: number | null; changedAt: Date | null }

export type ConsentPort = {
  activePurposes(tx: TenantTx, ids?: string[]): Promise<Purpose[]>
  // Žádost o souhlas z formuláře. Vrací žádost double opt-in, nebo null, když jsou všechny účely už udělené.
  request(tx: TenantTx, input: { subscriber: Subscriber; purposes: Purpose[]; formId: string | null; locale: string }): Promise<{ doiRequestId: string; messageId: string; expiresAt: Date } | null>
  statesFor(tx: TenantTx, subscriberId: string): Promise<ConsentEntry[]>
  // Výmaz: smaže stav a žádosti double opt-in, důkazy zůstávají bez adresy podle stanoviska P6 (ADR-225 bod 3).
  eraseFor(tx: TenantTx, subscriberIds: string[]): Promise<{ consentStates: number; doiRequests: number }>
  // Přehrání položky deníku po obnově ze zálohy (ADR-243). Jen odvolání, odhlášení a námitky.
  replay(tx: TenantTx, entry: ConsentJournalEntry): Promise<'applied' | 'already_applied' | 'missing_subscriber' | 'skipped'>
  purposeByKey(tx: TenantTx, key: string): Promise<Purpose | null>
  // Aktuální stav souhlasu odběratelů vůči účelu, odběratel bez záznamu má none (ADR-227 bod 1).
  statesOf(tx: TenantTx, subscriberIds: string[], purposeId: string): Promise<Map<string, State>>
  // Pole consent.<účel> pro podmínky segmentu s aktivními účely (ADR-282).
  segmentProvider(): SegmentFieldProvider
  // Odkazy patičky obchodní zprávy s tokenem podepsaným klíčem tenanta: centrum preferencí s odhlášením všeho (ADR-260).
  // Hlavičky odhlášení jedním kliknutím doplňuje brána odesílání (RFC 8058, ADR-276).
  messageLinks(tenantId: string, subscriberId: string, purposeKey: string): { preferences: string; unsubscribe: string }
  // Smí odběratel v tuto chvíli dostat obchodní sdělení s účelem? Jen aktivní účel typu marketing. U souhlasu jen stav
  // granted, u výjimky pro vlastní zákazníky každý stav kromě objected a withdrawn (§ 7 odst. 3 zákona 480/2004 Sb.).
  // Zda je odběratel zákazník, určuje segment kampaně (M8). Neznámý účel zprávu zastaví (ADR-277).
  mayReceive(tx: TenantTx, subscriberId: string, purposeKey: string): Promise<boolean>
  // Smí se u odběratele v tuto chvíli měřit otevření a kliky? Jen udělený souhlas s aktivním účelem typu tracking
  // (ADR-227 bod 5). Čte se při složení zprávy i při každé události měření (ADR-292, ADR-295).
  mayTrack(tx: TenantTx, subscriberId: string): Promise<boolean>
  // Volitelný port pro modul měření: posluchač se zavolá v transakci změny, když odběratel ztratí udělený souhlas
  // s účelem typu tracking, a s all po archivaci účelu typu tracking (ADR-290, ADR-295).
  onTrackingConsentEnded(listener: TrackingConsentListener): void
  // Posluchač změny stavu souhlasu v transakci změny: odvolání a odhlášení zastaví běhy řad, potvrzení double opt-in
  // z formuláře je spouštěč řady (volitelný port, ADR-302, ADR-304).
  onStateChange(listener: ConsentListener): void
}

export type TrackingConsentListener = (tx: TenantTx, target: { subscriberId: string } | { all: true }) => Promise<void>

export type ConsentChange = { subscriberId: string; purposeKey: string; action: 'request' | 'grant' | 'withdraw' | 'unsubscribe' | 'object'; state: State; channel: Channel; formId: string | null }
export type ConsentListener = (tx: TenantTx, change: ConsentChange) => Promise<void>

export type ConsentJournalEntry = { entry_id: string; tenant_id: string; occurred_at: string; action: string; channel: string; subscriber_id: string; email_hash: string; purpose_key: string; purpose_version: number; evidence_id: string }

export type ConsentDeps = {
  publicBaseUrl: string
  db: Db
  keys: TenantKeys
  journals: Journals
  policies: PolicyReader
  localization: Localization
  quota: QuotaBackend
  metrics: Metrics | null
  audience: AudiencePort
  delivery: DeliveryPort
  tenants: TenantsPort
}

export function consentModule(deps: ConsentDeps): { module: ModuleDefinition; port: ConsentPort } {
  const { audience, delivery, tenants } = deps
  const trackingListeners: TrackingConsentListener[] = []
  const writeState = stateWriter({ journals: deps.journals, metrics: deps.metrics, onTrackingEnded: async (tx, subscriberId) => {
    for (const l of trackingListeners) await l(tx, { subscriberId })
  } })
  const listeners: ConsentListener[] = []
  // Každá změna stavu jde přes tuto funkci, takže posluchači vidí odvolání a odhlášení ze všech kanálů včetně přehrání
  // deníku po obnově ze zálohy.
  const write: typeof writeState = async (tx, c) => {
    const after = await writeState(tx, c)
    if (after) for (const l of listeners) await l(tx, { subscriberId: c.subscriber.id, purposeKey: c.purpose.key, action: c.action, state: after, channel: c.channel, formId: c.formId ?? null })
    return after
  }

  const statesFor = async (tx: TenantTx, subscriberId: string): Promise<ConsentEntry[]> => {
    const purposes = await loadPurposes(tx)
    const states = await currentStates(tx, subscriberId)
    return purposes
      .filter((p) => p.status === 'active' || states.has(p.id))
      .map((p) => {
        const s = states.get(p.id)
        return { purposeId: p.id, purposeKey: p.key, state: s?.state ?? 'none', purposeVersion: s?.version ?? null, changedAt: s?.changedAt ?? null }
      })
  }

  const port: ConsentPort = {
    onStateChange(listener) {
      listeners.push(listener)
    },
    async mayReceive(tx, subscriberId, purposeKey) {
      const purpose = (await loadPurposes(tx, { keys: [purposeKey] }))[0]
      if (!purpose || purpose.status !== 'active' || purpose.type !== 'marketing') return false
      const state = (await currentStates(tx, subscriberId)).get(purpose.id)?.state ?? 'none'
      return purpose.legalBasis === 'consent' ? state === 'granted' : state !== 'objected' && state !== 'withdrawn'
    },
    async mayTrack(tx, subscriberId) {
      const tracking = (await loadPurposes(tx, { activeOnly: true })).filter((p) => p.type === 'tracking' && p.legalBasis === 'consent')
      if (!tracking.length) return false
      const states = await currentStates(tx, subscriberId)
      return tracking.some((p) => states.get(p.id)?.state === 'granted')
    },
    onTrackingConsentEnded(listener) {
      trackingListeners.push(listener)
    },
    activePurposes: (tx, ids) => loadPurposes(tx, { activeOnly: true, ...(ids ? { ids } : {}) }),
    async request(tx, input) {
      let changed = false
      const ttl = await deps.policies.get<number>(tx, 'double_opt_in_ttl_hours')
      const expiresAt = new Date(Date.now() + ttl * 3_600_000)
      const doi = await tx.insertInto('consent.doi_requests').values({ tenant_id: tx.tenantId, subscriber_id: input.subscriber.id, purpose_ids: input.purposes.map((p) => p.id), form_id: input.formId, locale: input.locale, expires_at: expiresAt, confirmed_at: null }).returning(['id', 'message_id']).executeTakeFirstOrThrow()
      for (const purpose of input.purposes) {
        const after = await write(tx, { subscriber: input.subscriber, purpose, action: 'request', channel: 'form', locale: input.locale, formId: input.formId, doiRequestId: doi.id })
        if (after) changed = true
      }
      if (!changed) {
        await tx.deleteFrom('consent.doi_requests').where('id', '=', doi.id).execute()
        return null
      }
      return { doiRequestId: doi.id, messageId: doi.message_id, expiresAt }
    },
    statesFor,
    async eraseFor(tx, ids) {
      if (!ids.length) return { consentStates: 0, doiRequests: 0 }
      const s = await tx.deleteFrom('consent.states').where('subscriber_id', 'in', ids).executeTakeFirst()
      const d = await tx.deleteFrom('consent.doi_requests').where('subscriber_id', 'in', ids).executeTakeFirst()
      return { consentStates: Number(s.numDeletedRows), doiRequests: Number(d.numDeletedRows) }
    },
    async replay(tx, entry) {
      const done = await tx.selectFrom('consent.journal_replays').select('outcome').where('entry_id', '=', entry.entry_id).executeTakeFirst()
      if (done) return 'already_applied'
      let outcome: 'applied' | 'already_applied' | 'missing_subscriber' | 'skipped' = 'skipped'
      if (['withdraw', 'unsubscribe', 'object'].includes(entry.action)) {
        const sub = (await audience.get(tx, entry.subscriber_id)) ?? (await audience.findByHash(tx, Buffer.from(entry.email_hash, 'hex')))
        const purpose = (await loadPurposes(tx, { keys: [entry.purpose_key] }))[0]
        if (!sub || sub.status === 'erased') outcome = 'missing_subscriber'
        else if (!purpose) outcome = 'skipped'
        else {
          const after = await write(tx, { subscriber: sub, purpose, action: entry.action as 'withdraw' | 'unsubscribe' | 'object', channel: 'journal_replay', locale: sub.locale })
          outcome = after ? 'applied' : 'already_applied'
        }
      }
      await tx.insertInto('consent.journal_replays').values({ tenant_id: tx.tenantId, entry_id: entry.entry_id, outcome, applied_at: new Date() }).execute()
      return outcome
    },
    async purposeByKey(tx, key) {
      return (await loadPurposes(tx, { keys: [key] }))[0] ?? null
    },
    async statesOf(tx, subscriberIds, purposeId) {
      const out = new Map<string, State>(subscriberIds.map((id) => [id, 'none']))
      if (!subscriberIds.length) return out
      const rows = await tx.selectFrom('consent.states').select(['subscriber_id', 'state']).where('purpose_id', '=', purposeId).where('subscriber_id', 'in', subscriberIds).execute()
      for (const r of rows) out.set(r.subscriber_id, r.state as State)
      return out
    },
    segmentProvider: () => consentProvider,
    messageLinks(tenantId, subscriberId) {
      const pref = deps.keys.sign(tenantId, { k: 'pref', s: subscriberId })
      const preferences = `${deps.publicBaseUrl}/v1/public/preferences?token=${encodeURIComponent(pref)}`
      return { preferences, unsubscribe: preferences }
    },
  }

  const STATES: State[] = ['none', 'pending', 'granted', 'withdrawn', 'objected']
  const consentProvider: SegmentFieldProvider = {
    group: 'consent',
    async fields(tx, locale) {
      const t = await tenants.info(tx)
      return (await loadPurposes(tx, { activeOnly: true })).map((p): SegmentFieldDef => ({ key: `consent.${p.key}`, type: 'enum', values: STATES, group: 'consent', label: labelOf(p, locale, t.defaultLocale).label, personal: false, ref: p.id }))
    },
    valueSql(field) {
      if (!field.ref) return sql`NULL::jsonb`
      // Odběratel bez záznamu stavu má none.
      return sql`coalesce((SELECT to_jsonb(c.state) FROM consent.states c WHERE c.subscriber_id = s.id AND c.purpose_id = ${field.ref}::uuid), '"none"'::jsonb)`
    },
    async values(tx, subscribers, fields) {
      const out = new Map<string, Record<string, unknown>>(subscribers.map((x) => [x.id, {}]))
      for (const f of fields) {
        if (!f.ref) continue
        const states = await port.statesOf(tx, subscribers.map((x) => x.id), f.ref)
        for (const [id, st] of states) out.get(id)![f.key] = st
      }
      return out
    },
  }

  const consentBody = (c: ConsentEntry) => ({ purpose_id: c.purposeId, purpose_key: c.purposeKey, state: c.state, purpose_version: c.purposeVersion, changed_at: c.changedAt?.toISOString() ?? null })

  const subscriberBody = async (tx: TenantTx, subs: Subscriber[]) => {
    const locked = await audience.lockedIds(tx, subs.map((s) => s.id))
    const suppressed = await delivery.suppressedHashes(tx, subs.flatMap((s) => (s.emailHash ? [s.emailHash] : [])))
    return subs.map((s) => ({
      id: s.id,
      email: s.email,
      locale: s.locale,
      status: s.status,
      locked: locked.has(s.id),
      crm_contact_id: s.crmContactId,
      crm_lead_id: s.crmLeadId,
      source: s.source,
      confirmed_at: s.confirmedAt?.toISOString() ?? null,
      suppressed: s.emailHash ? suppressed.has(s.emailHash.toString('hex')) : false,
      created_at: s.createdAt.toISOString(),
      updated_at: s.updatedAt.toISOString(),
      version: s.version,
    }))
  }

  const detail = async (tx: TenantTx, s: Subscriber) => {
    const [base] = await subscriberBody(tx, [s])
    const evidence = await tx
      .selectFrom('consent.evidence')
      .select(['id', 'purpose_key', 'action', 'state_after', 'purpose_version', 'locale', 'channel', 'form_id', 'doi_confirmed_at', 'occurred_at'])
      .where('subscriber_id', '=', s.id)
      .orderBy('occurred_at', 'desc')
      .orderBy('id', 'desc')
      .limit(100)
      .execute()
    const attributes = await audience.attributesOf(tx, s.id)
    const localRequest = (await audience.locksOf(tx, s.id)).find((l) => l.origin === 'marketing')
    return {
      ...base,
      consents: (await statesFor(tx, s.id)).map(consentBody),
      attributes: attributes.map((a) => ({ key: a.key, type: a.type, value: a.value, source_entity: a.sourceEntity, updated_at: a.updatedAt.toISOString() })),
      erasure_request_id: localRequest?.requestId ?? null,
      evidence: evidence.map((e) => ({ ...e, doi_confirmed_at: e.doi_confirmed_at?.toISOString() ?? null, occurred_at: e.occurred_at.toISOString() })),
    }
  }

  // Veřejné odhlášení a preference: platný token se nikdy neodmítne, nad limit se jen zpomalí (plán oddíl 14).
  const slowDown = async (ctx: PublicContext, tenantId: string, tx: TenantTx) => {
    const perMinute = await deps.policies.get<number>(tx, 'unsubscribe_quota_per_ip_per_minute')
    const d = await deps.quota.take(`unsub:${tenantId}:${deps.keys.ipKey(tenantId, ctx.ip)}`, perMinute, perMinute)
    if (!d.allowed) await new Promise((r) => setTimeout(r, Math.min(1000, d.retryAfterSeconds * 1000)))
  }

  // Odhlášení ze všech účelů obchodního sdělení i měření (ADR-227). Vrací počet změněných účelů.
  const unsubscribeAll = async (tx: TenantTx, sub: Subscriber, channel: Channel, locale: string, onlyKey?: string) => {
    const purposes = (await loadPurposes(tx)).filter((p) => !onlyKey || p.key === onlyKey)
    let n = 0
    for (const purpose of purposes) if (await write(tx, { subscriber: sub, purpose, action: 'unsubscribe', channel, locale })) n++
    return n
  }

  const preferenceItems = async (tx: TenantTx, sub: Subscriber, locale: string): Promise<PreferenceItem[]> => {
    const t = await tenants.info(tx)
    const states = await currentStates(tx, sub.id)
    return (await loadPurposes(tx, { activeOnly: true })).map((p) => {
      const state = states.get(p.id)?.state ?? 'none'
      const text = labelOf(p, locale, t.defaultLocale)
      return { key: p.key, label: text.label, description: text.description, checked: state === 'granted' || (p.legalBasis === 'customer_exemption' && state !== 'objected') }
    })
  }

  // Načte odběratele z tokenu odkazu. Neplatný token, vymazaný nebo zamčený odběratel dá stejnou chybu bez podrobností.
  const fromLink = async (tx: TenantTx, subscriberId: string): Promise<Subscriber | null> => {
    const sub = await audience.get(tx, subscriberId)
    if (!sub || sub.status === 'erased') return null
    return sub
  }

  const pageLocale = (ctx: PublicContext, preferred?: string | null) => deps.localization.negotiate(ctx.acceptLanguage, preferred ?? null)
  const invalidLink = (ctx: PublicContext) => {
    const locale = pageLocale(ctx)
    return messagePage(400, locale, deps.localization.translator(locale), 'public.invalid.title', 'public.invalid.text')
  }
  const journalDown = (ctx: PublicContext, locale: string) => messagePage(503, locale, deps.localization.translator(locale), 'public.unavailable.title', 'public.unavailable.text')

  async function complaint(item: { tenantId: string; payload: Record<string, unknown> }) {
    await withTenant(deps.db, item.tenantId, async (tx) => {
      const sub = await audience.get(tx, String(item.payload.subscriber_id))
      if (!sub || sub.status === 'erased') return
      const purposes = (await loadPurposes(tx)).filter((p) => p.type === 'marketing')
      for (const purpose of purposes) await write(tx, { subscriber: sub, purpose, action: 'withdraw', channel: 'complaint', locale: sub.locale })
    })
    return 'done' as const
  }

  // Úklid nepotvrzených přihlášení po politice pending_subscriber_retention_days (ADR-231 bod 3).
  async function cleanupPending(tenantId: string) {
    await withTenant(deps.db, tenantId, async (tx) => {
      const days = await deps.policies.get<number>(tx, 'pending_subscriber_retention_days')
      const cutoff = new Date(Date.now() - days * 86_400_000)
      const candidates = await tx
        .selectFrom('consent.doi_requests as d')
        .select('d.subscriber_id')
        .where('d.confirmed_at', 'is', null)
        .where('d.created_at', '<', cutoff)
        .where(({ not, exists, selectFrom }) => not(exists(selectFrom('consent.states as s').select('s.subscriber_id').whereRef('s.subscriber_id', '=', 'd.subscriber_id').where('s.state', 'in', ['granted', 'objected', 'withdrawn']))))
        .where(({ not, exists, selectFrom }) => not(exists(selectFrom('consent.doi_requests as n').select('n.id').whereRef('n.subscriber_id', '=', 'd.subscriber_id').where('n.created_at', '>=', cutoff))))
        .distinct()
        .limit(1000)
        .execute()
      const deleted = await audience.deleteUnconfirmed(tx, candidates.map((c) => c.subscriber_id))
      if (deleted.length) {
        await tx.deleteFrom('consent.states').where('subscriber_id', 'in', deleted).execute()
        await tx.deleteFrom('consent.doi_requests').where('subscriber_id', 'in', deleted).execute()
      }
    })
  }

  const subscriberOr404 = async (ctx: ApiContext) => {
    const s = await audience.get(ctx.tx, String(ctx.params.id))
    if (!s) throw problems.notFound()
    return s
  }

  return {
    port,
    module: {
      id: 'consent',
      category: 'domain',
      dependsOn: ['tenants', 'audience', 'delivery'],
      schema: 'consent',
      operations: {
        async listSubscribers(ctx) {
          const limit = Number(ctx.query.limit ?? 50)
          let hash: Buffer | null = null
          if (typeof ctx.query.email === 'string' && ctx.query.email) {
            const email = normalizeEmail(ctx.query.email)
            if (!email) return { status: 200, body: { items: [], next_cursor: null } }
            hash = deps.keys.emailHash(ctx.tenantId, email)
          }
          const rows = await audience.list(ctx.tx, { limit: limit + 1, before: decodeCursor(ctx.query.cursor), hash, status: typeof ctx.query.status === 'string' ? ctx.query.status : null })
          const page = rows.slice(0, limit)
          return { status: 200, body: { items: await subscriberBody(ctx.tx, page), next_cursor: rows.length > limit ? encodeCursor(page[page.length - 1]!.createdAt, page[page.length - 1]!.id) : null } }
        },
        async getSubscriber(ctx) {
          const s = await subscriberOr404(ctx)
          return { status: 200, body: await detail(ctx.tx, s), headers: { ETag: etag(s.version) } }
        },
        async withdrawConsent(ctx) {
          const s = await subscriberOr404(ctx)
          if (s.status === 'erased') throw problems.conflict(msg('api.consent.odberatel_vymazan'))
          const purpose = (await loadPurposes(ctx.tx, { keys: [String(ctx.params.purpose_key)] }))[0]
          if (!purpose) throw problems.notFound()
          await write(ctx.tx, { subscriber: s, purpose, action: 'withdraw', channel: 'admin', locale: s.locale, actorId: ctx.principal.id })
          await writeAudit(ctx.tx, { actorType: 'user', actorId: ctx.principal.id, action: 'consent.withdrawn_by_user', entityType: 'subscriber', entityId: s.id, changedFields: [purpose.key], correlationId: ctx.correlationId })
          return { status: 200, body: await detail(ctx.tx, (await audience.get(ctx.tx, s.id))!) }
        },
        // Tvar odpovědi určuje konektor marketing v CRM (docs/integrace/marketing-souhlas.md, ADR-237).
        async getConsentsByCrmRef(ctx) {
          const type = String(ctx.params.crm_type) as CrmType
          const subs = (await audience.findByCrmRef(ctx.tx, type, String(ctx.params.crm_id))).filter((s) => s.status === 'active').sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
          const sub = subs[0]
          if (!sub) throw problems.notFound()
          const defaultLocale = (await tenants.info(ctx.tx)).defaultLocale
          const purposes = await loadPurposes(ctx.tx)
          const states = await currentStates(ctx.tx, sub.id)
          const consents = purposes
            .filter((p) => p.status === 'active' || states.has(p.id))
            .slice(0, 50)
            .map((p) => {
              const s = states.get(p.id)
              const translations = Object.fromEntries(Object.entries(p.texts).filter(([l]) => l !== defaultLocale).map(([l, x]) => [l, x.label]))
              return { purpose: p.key, purpose_type: p.type, label: labelOf(p, defaultLocale, defaultLocale).label, ...(Object.keys(translations).length ? { label_translations: translations } : {}), status: s?.state ?? 'none', changed_at: s?.changedAt.toISOString() ?? null }
            })
          return { status: 200, body: { suppressed: !!sub.emailHash && (await delivery.isSuppressed(ctx.tx, sub.emailHash)), consents } }
        },
        async listPurposes(ctx) {
          return { status: 200, body: { items: (await loadPurposes(ctx.tx)).map(purposeBody) } }
        },
        async createPurpose(ctx) {
          const b = ctx.body as { key: string; type: Purpose['type']; legal_basis: Purpose['legalBasis']; texts: PurposeTexts }
          checkTexts(b.texts, (await tenants.info(ctx.tx)).defaultLocale)
          const p = await createPurpose(ctx.tx, { key: b.key, type: b.type, legalBasis: b.legal_basis, texts: b.texts, by: ctx.principal.id })
          await writeAudit(ctx.tx, { actorType: 'user', actorId: ctx.principal.id, action: 'consent.purpose_created', entityType: 'purpose', entityId: p.id, correlationId: ctx.correlationId })
          return { status: 201, body: purposeBody(p), headers: { ETag: etag(p.version) } }
        },
        async getPurpose(ctx) {
          const p = (await loadPurposes(ctx.tx, { ids: [String(ctx.params.id)] }))[0]
          if (!p) throw problems.notFound()
          return { status: 200, body: purposeBody(p), headers: { ETag: etag(p.version) } }
        },
        async updatePurpose(ctx) {
          const p = (await loadPurposes(ctx.tx, { ids: [String(ctx.params.id)] }))[0]
          if (!p) throw problems.notFound()
          requireVersion(ctx.ifMatch, p.version)
          const b = ctx.body as { texts?: PurposeTexts; status?: Purpose['status'] }
          if (b.texts) checkTexts(b.texts, (await tenants.info(ctx.tx)).defaultLocale)
          const updated = await updatePurpose(ctx.tx, p, b, ctx.principal.id)
          // Archivace účelu měření ukončí souhlas s měřením všem, kdo neměli jiný udělený účel měření (ADR-295).
          if (p.type === 'tracking' && p.status === 'active' && updated.status === 'archived') for (const l of trackingListeners) await l(ctx.tx, { all: true })
          await writeAudit(ctx.tx, { actorType: 'user', actorId: ctx.principal.id, action: 'consent.purpose_updated', entityType: 'purpose', entityId: p.id, changedFields: Object.keys(b), correlationId: ctx.correlationId })
          return { status: 200, body: purposeBody(updated), headers: { ETag: etag(updated.version) } }
        },
      },
      publicOperations: {
        // Stránka s tlačítkem. Otevření odkazu samo nic nezmění, odkazy otevírají skenery pošty (ADR-227 bod 4).
        async getConfirmPage(ctx) {
          const token = String(ctx.query.token)
          const v = deps.keys.verify(token, 'doi')
          if (!v) return invalidLink(ctx)
          const locale = pageLocale(ctx)
          return confirmPage(locale, deps.localization.translator(locale), token)
        },
        async confirmSubscription(ctx) {
          const v = deps.keys.verify(String(ctx.body!.token), 'doi')
          if (!v) return invalidLink(ctx)
          try {
            return await withTenant(deps.db, v.tenantId, async (tx) => {
              const doi = await tx.selectFrom('consent.doi_requests').selectAll().where('id', '=', String(v.payload.r)).forUpdate().executeTakeFirst()
              if (!doi) return invalidLink(ctx)
              const sub = await fromLink(tx, doi.subscriber_id)
              const locale = pageLocale(ctx, doi.locale)
              const t = deps.localization.translator(locale)
              if (!sub || (await audience.lockedIds(tx, [sub.id])).size) return invalidLink(ctx)
              if (doi.confirmed_at) return messagePage(200, locale, t, 'public.confirm.done_title', 'public.confirm.already')
              if (doi.expires_at.getTime() < Date.now()) return messagePage(400, locale, t, 'public.confirm.expired_title', 'public.confirm.expired')
              const confirmedAt = new Date()
              for (const purpose of await loadPurposes(tx, { ids: doi.purpose_ids })) {
                const state = (await currentStates(tx, sub.id)).get(purpose.id)?.state
                if (state === 'pending') await write(tx, { subscriber: sub, purpose, action: 'grant', channel: 'double_opt_in', locale: doi.locale, formId: doi.form_id, doiRequestId: doi.id, doiConfirmedAt: confirmedAt })
              }
              await tx.updateTable('consent.doi_requests').set({ confirmed_at: confirmedAt }).where('id', '=', doi.id).execute()
              await audience.markConfirmed(tx, sub.id)
              return messagePage(200, locale, t, 'public.confirm.done_title', 'public.confirm.done')
            })
          } catch (e) {
            if (e instanceof ProblemError && e.slug === 'journal-unavailable') return journalDown(ctx, pageLocale(ctx))
            throw e
          }
        },
        async getPreferencesPage(ctx) {
          const token = String(ctx.query.token)
          const v = deps.keys.verify(token, 'pref')
          if (!v) return invalidLink(ctx)
          return withTenant(deps.db, v.tenantId, async (tx) => {
            await slowDown(ctx, v.tenantId, tx)
            const sub = await fromLink(tx, String(v.payload.s))
            if (!sub) return invalidLink(ctx)
            const locale = pageLocale(ctx, sub.locale)
            return preferencesPage(locale, deps.localization.translator(locale), token, await preferenceItems(tx, sub, locale), null)
          })
        },
        async savePreferences(ctx) {
          const body = ctx.body as { token: string; action: 'save' | 'unsubscribe_all'; purposes?: string | string[] }
          const v = deps.keys.verify(body.token, 'pref')
          if (!v) return invalidLink(ctx)
          try {
            return await withTenant(deps.db, v.tenantId, async (tx) => {
              await slowDown(ctx, v.tenantId, tx)
              const sub = await fromLink(tx, String(v.payload.s))
              if (!sub) return invalidLink(ctx)
              const locale = pageLocale(ctx, sub.locale)
              const t = deps.localization.translator(locale)
              if (body.action === 'unsubscribe_all') {
                await unsubscribeAll(tx, sub, 'preference_center', locale)
              } else {
                const checked = new Set([body.purposes ?? []].flat())
                for (const purpose of await loadPurposes(tx, { activeOnly: true })) {
                  // Udělení přes centrum preferencí: adresa je ověřená tokenem z e-mailu na tuto adresu.
                  if (checked.has(purpose.key)) await write(tx, { subscriber: sub, purpose, action: 'grant', channel: 'preference_center', locale })
                  else await write(tx, { subscriber: sub, purpose, action: 'withdraw', channel: 'preference_center', locale })
                }
              }
              const notice = t(msg(body.action === 'unsubscribe_all' ? 'public.preferences.unsubscribed' : 'public.preferences.saved'))
              return preferencesPage(locale, t, body.token, await preferenceItems(tx, sub, locale), notice)
            })
          } catch (e) {
            if (e instanceof ProblemError && e.slug === 'journal-unavailable') return journalDown(ctx, pageLocale(ctx))
            throw e
          }
        },
        // RFC 8058: POST s List-Unsubscribe=One-Click, bez cookies a autorizace, odpověď 200 bez přesměrování.
        async oneClickUnsubscribe(ctx) {
          const v = deps.keys.verify(String(ctx.query.token), 'unsub')
          const locale = pageLocale(ctx)
          const t = deps.localization.translator(locale)
          const text = (status: number, key: string) => ({ status, type: 'text/plain; charset=utf-8', headers: { 'Cache-Control': 'no-store', 'Content-Language': locale }, body: t(msg(key)) })
          if (!v) return text(400, 'public.one_click.invalid')
          try {
            return await withTenant(deps.db, v.tenantId, async (tx) => {
              await slowDown(ctx, v.tenantId, tx)
              const sub = await fromLink(tx, String(v.payload.s))
              // Vymazaný odběratel je už odhlášený, odpověď je stejná jako úspěch, aby nic neprozradila.
              if (sub) await unsubscribeAll(tx, sub, 'one_click', sub.locale, typeof v.payload.p === 'string' ? v.payload.p : undefined)
              return text(200, 'public.one_click.done')
            })
          } catch (e) {
            if (e instanceof ProblemError && e.slug === 'journal-unavailable') return { ...text(503, 'public.one_click.unavailable'), headers: { 'Retry-After': '5', 'Content-Language': locale } }
            throw e
          }
        },
      },
      outboxHandlers: { 'consent.complaint_received': complaint },
      jobs: [{ name: 'consent.pending_cleanup', intervalSeconds: async () => 3600, run: cleanupPending }],
    },
  }
}

