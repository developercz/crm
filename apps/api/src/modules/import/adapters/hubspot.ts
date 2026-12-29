import type { OutboundCall, OutboundGateway } from '../../../platform/outbound.js'
import { SourceError, type CatalogCall, type ImportAdapter, type ImportObject, type ReadOptions, type SourceCatalog, type SourceLinks, type SourcePage, type SourcePipeline, type SourceProperty, type SourceRecord } from './types.js'

// Adaptér HubSpot (ADR-143). Čte jen pro čtení tokenem aplikace v hlavičce Authorization: Bearer. Token vydá soukromá aplikace
// účtu, od 26. 10. 2026 aplikace se statickým tokenem na nové vývojářské platformě, starší soukromé aplikace dál fungují.
// Cesty jsou ve verzi API 2026-09 podle data, starší cesty /crm/v3 HubSpot přestane podporovat v září 2027.
// Ověřeno v dokumentaci developers.hubspot.com k 20. 12. 2026, neověřené údaje jsou v docs/provoz/import-dat.md.
export const HUBSPOT_API_VERSION = '2026-09'
// Velikost stránky seznamu objektů. Dokumentace maximum neuvádí, 100 je nejvyšší hodnota, kterou HubSpot u seznamů běžně přijímá.
const PAGE_SIZE = 100
const RATE_LIMIT_RETRIES = 5
const SERVER_ERROR_RETRIES = 3

// Volání jdou přes bránu odchozích volání (ADR-163). Brána čte hlavičky X-HubSpot-RateLimit-*, sdílí čekání po 429
// mezi pody a nechává rezervu okna jiným integracím zákazníka podle politiky outbound_partner_reserve_percent.
export type HubSpotOptions = {
  token: string
  baseUrl: string
  requestTimeoutMs: number
  outbound: OutboundGateway
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

// Rozsah limitu v bráně. Nasazení má jeden účet HubSpot, limit platí pro účet (zadání kvót 3.8).
const SCOPE = 'hubspot'

type HubSpotObject = { id: string; properties: Record<string, string | null | undefined>; archived?: boolean; associations?: Record<string, { results?: { id: string; type?: string }[] }> }
type HubSpotList = { results: HubSpotObject[]; paging?: { next?: { after?: string } } }

const ACTIVITY_TYPES = ['calls', 'emails', 'meetings', 'notes'] as const
type ActivityType = (typeof ACTIVITY_TYPES)[number]

// Leady HubSpotu jsou kontakty ve fázi životního cyklu lead (ADR-160). Převedou se jako leady CRM a kontakt CRM z nich
// nevznikne. Stav leadu je vlastnost hs_lead_status, kontakt bez ní má v katalogu stav LEAD_STATUS_EMPTY. Objekt Leads
// HubSpotu se nepoužívá.
export const LEAD_LIFECYCLE_STAGE = 'lead'
export const LEAD_STATUS_EMPTY = '_none'

const PROPERTIES: Record<string, string[]> = {
  companies: ['name', 'hubspot_owner_id'],
  contacts: ['firstname', 'lastname', 'email', 'phone', 'mobilephone', 'company', 'lifecyclestage', 'hs_lead_status', 'hubspot_owner_id'],
  deals: ['dealname', 'amount', 'deal_currency_code', 'closedate', 'pipeline', 'dealstage', 'hubspot_owner_id'],
  calls: ['hs_timestamp', 'hs_call_title', 'hs_call_body', 'hs_call_duration', 'hubspot_owner_id'],
  emails: ['hs_timestamp', 'hs_email_subject', 'hs_email_text', 'hubspot_owner_id'],
  meetings: ['hs_timestamp', 'hs_meeting_title', 'hs_meeting_body', 'hs_meeting_start_time', 'hs_meeting_end_time', 'hubspot_owner_id'],
  notes: ['hs_timestamp', 'hs_note_body', 'hubspot_owner_id'],
  tasks: ['hs_timestamp', 'hs_task_subject', 'hs_task_status', 'hubspot_owner_id'],
}
const ASSOCIATIONS: Record<string, string[]> = {
  companies: [],
  contacts: ['companies'],
  deals: ['companies', 'contacts'],
  calls: ['companies', 'contacts', 'deals'],
  emails: ['companies', 'contacts', 'deals'],
  meetings: ['companies', 'contacts', 'deals'],
  notes: ['companies', 'contacts', 'deals'],
  tasks: ['companies', 'contacts', 'deals'],
}

const defaultSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })

const text = (v: string | null | undefined) => {
  const t = v?.trim()
  return t ? t : null
}

// hs_timestamp a další časy přichází jako milisekundy Unix nebo čas v UTC podle ISO 8601.
export function hubspotTime(v: string | null | undefined): Date | null {
  const t = text(v)
  if (!t) return null
  const d = /^\d+$/.test(t) ? new Date(Number(t)) : new Date(t)
  return Number.isNaN(d.getTime()) ? null : d
}

// Vazby záznamu. Primární vazba bez štítku má přednost před vazbami s typem končícím na _unlabeled. Vazba na kontakt jde
// i mezi vazby na leady, protože kontakt ve fázi lead je v CRM lead (ADR-160). Cíl najde modul import podle původu.
function links(o: HubSpotObject): SourceLinks {
  const ids = (key: string) => {
    const results = o.associations?.[key]?.results ?? []
    const ordered = [...results.filter((r) => !r.type?.endsWith('unlabeled')), ...results.filter((r) => r.type?.endsWith('unlabeled'))]
    return [...new Set(ordered.map((r) => String(r.id)))]
  }
  return { accounts: ids('companies'), contacts: ids('contacts'), deals: ids('deals'), leads: ids('contacts') }
}

// Surové hodnoty vlastností z mapování vlastních polí (ADR-204). Prázdná hodnota je null.
function customOf(o: HubSpotObject, names: string[] | undefined): { custom?: Record<string, string | null> } {
  if (!names?.length) return {}
  return { custom: Object.fromEntries(names.map((n) => [n, text(o.properties[n])])) }
}

type HubSpotProperty = { name?: string; label?: string; type?: string; hidden?: boolean; archived?: boolean; calculated?: boolean; options?: { label?: string; value?: string; hidden?: boolean }[] }
// Vlastnosti objektu pro mapování. Skryté a archivované vlastnosti se nenabízejí.
function properties(list: HubSpotProperty[]): SourceProperty[] {
  return list
    .filter((p) => p.name && !p.hidden && !p.archived)
    .map((p) => ({ name: p.name!, label: p.label ?? p.name!, type: p.type ?? 'string', options: (p.options ?? []).filter((o) => o.value && !o.hidden).map((o) => ({ value: o.value!, label: o.label ?? o.value! })) }))
    .sort((a, b) => a.label.localeCompare(b.label, 'cs'))
}

function pipeline(p: { id: string; label: string; archived?: boolean; stages?: { id: string; label: string; archived?: boolean; metadata?: Record<string, string> }[] }): SourcePipeline {
  return {
    id: String(p.id),
    label: p.label,
    archived: !!p.archived,
    stages: (p.stages ?? []).map((s) => {
      const probability = s.metadata?.probability !== undefined ? Number(s.metadata.probability) : NaN
      const closed = s.metadata?.isClosed === 'true' ? true : s.metadata?.isClosed === 'false' ? false : null
      return { id: String(s.id), label: s.label, archived: !!s.archived, closed, won: null, probability: Number.isFinite(probability) ? probability : null }
    }),
  }
}

export function hubspotAdapter(opts: HubSpotOptions): ImportAdapter {
  const sleep = opts.sleep ?? defaultSleep

  async function call<T>(path: string, query: Record<string, string>, c: OutboundCall): Promise<T> {
    const signal = c.signal
    const url = new URL(path, opts.baseUrl)
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v)
    let rateLimited = 0
    let serverErrors = 0
    for (;;) {
      let res: Response
      try {
        res = await opts.outbound.fetch({ ...c, system: 'hubspot', scope: SCOPE, url, init: { headers: { Authorization: `Bearer ${opts.token}`, Accept: 'application/json' } }, timeoutMs: opts.requestTimeoutMs })
      } catch (e) {
        if (signal.aborted || !(e instanceof Error) || !['TimeoutError', 'TypeError'].includes(e.name)) throw e
        if (++serverErrors > SERVER_ERROR_RETRIES) throw new SourceError(e.name === 'TimeoutError' ? 'source_timeout' : 'source_unavailable', true)
        await sleep(1000 * 2 ** (serverErrors - 1), signal)
        continue
      }
      if (res.status === 429) {
        // Denní limit se obnoví o půlnoci v pásmu účtu, běh se zastaví a admin ho spustí znovu. Krátkodobý limit počká
        // brána: odpověď 429 zapsala sdílené čekání na délku okna a další volání ho dodrží ve všech podech.
        const body = (await res.json().catch(() => ({}))) as { policyName?: string }
        if (body.policyName === 'DAILY') throw new SourceError('source_daily_limit', false)
        if (++rateLimited > RATE_LIMIT_RETRIES) throw new SourceError('source_unavailable', true)
        continue
      }
      if (res.status >= 500) {
        await res.body?.cancel()
        if (++serverErrors > SERVER_ERROR_RETRIES) throw new SourceError('source_unavailable', true)
        await sleep(1000 * 2 ** (serverErrors - 1), signal)
        continue
      }
      if (res.status === 401) throw new SourceError('source_unauthorized', false)
      if (res.status === 403) throw new SourceError('source_forbidden', false)
      if (!res.ok) throw new SourceError('source_bad_response', false)
      const body = await res.json().catch(() => null)
      if (!body || typeof body !== 'object') throw new SourceError('source_bad_response', false)
      return body as T
    }
  }

  async function list(type: string, after: string | null, extraProperties: string[], c: OutboundCall): Promise<HubSpotList> {
    const query: Record<string, string> = { limit: String(PAGE_SIZE), archived: 'false', properties: [...new Set([...PROPERTIES[type]!, ...extraProperties])].join(',') }
    if (ASSOCIATIONS[type]!.length) query.associations = ASSOCIATIONS[type]!.join(',')
    if (after) query.after = after
    const body = await call<HubSpotList>(`/crm/objects/${HUBSPOT_API_VERSION}/${type}`, query, c)
    if (!Array.isArray(body.results)) throw new SourceError('source_bad_response', false)
    return body
  }

  const next = (b: HubSpotList) => b.paging?.next?.after ?? null
  const owner = (o: HubSpotObject) => text(o.properties.hubspot_owner_id)
  const phone = (o: HubSpotObject) => text(o.properties.phone) ?? text(o.properties.mobilephone)
  const isLead = (o: HubSpotObject) => text(o.properties.lifecyclestage) === LEAD_LIFECYCLE_STAGE

  function activity(type: ActivityType, o: HubSpotObject): SourceRecord {
    const p = o.properties
    const base = { kind: 'activities' as const, object: type, id: String(o.id), ownerId: owner(o), occurredAt: hubspotTime(p.hs_timestamp), links: links(o) }
    if (type === 'calls') {
      const ms = Number(p.hs_call_duration)
      return { ...base, activityKind: 'call', subject: text(p.hs_call_title), body: text(p.hs_call_body), durationSeconds: Number.isFinite(ms) && p.hs_call_duration ? Math.round(ms / 1000) : null }
    }
    if (type === 'emails') return { ...base, activityKind: 'email', subject: text(p.hs_email_subject), body: text(p.hs_email_text), durationSeconds: null }
    if (type === 'meetings') {
      const start = hubspotTime(p.hs_meeting_start_time)
      const end = hubspotTime(p.hs_meeting_end_time)
      const seconds = start && end && end > start ? Math.round((end.getTime() - start.getTime()) / 1000) : null
      return { ...base, activityKind: 'meeting', subject: text(p.hs_meeting_title), body: text(p.hs_meeting_body), durationSeconds: seconds }
    }
    return { ...base, activityKind: 'note', subject: null, body: text(p.hs_note_body), durationSeconds: null }
  }

  return {
    source: 'hubspot',
    // Lead CRM z HubSpotu má původ v objektu contacts (ADR-160).
    objectNames: { accounts: 'companies', contacts: 'contacts', deals: 'deals', leads: 'contacts' },

    async catalog(signal, how?: CatalogCall): Promise<SourceCatalog> {
      const c: OutboundCall = { signal, pool: how?.pool ?? 'bulk', ...(how?.deadline !== undefined ? { deadline: how.deadline } : {}) }
      const account = await call<{ portalId?: number; companyCurrency?: string }>(`/account-info/${HUBSPOT_API_VERSION}/details`, {}, c)
      if (account.portalId === undefined) throw new SourceError('source_bad_response', false)
      const deals = await call<{ results?: unknown[] }>(`/crm/pipelines/${HUBSPOT_API_VERSION}/deals`, {}, c)
      // Stavy leadu jsou možnosti vlastnosti hs_lead_status kontaktu. Skrytá možnost je archivovaná.
      const status = await call<{ label?: string; options?: { label?: string; value?: string; hidden?: boolean; displayOrder?: number }[] }>(`/crm/properties/${HUBSPOT_API_VERSION}/contacts/hs_lead_status`, {}, c)
      if (!Array.isArray(status.options)) throw new SourceError('source_bad_response', false)
      const options = [...status.options].filter((o) => o.value).sort((a, b) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0))
      const owners: SourceCatalog['owners'] = []
      for (const archived of ['false', 'true']) {
        let after: string | null = null
        do {
          const page: { results?: { id: string; firstName?: string; lastName?: string; email?: string; archived?: boolean }[]; paging?: { next?: { after?: string } } } = await call(
            `/crm/owners/${HUBSPOT_API_VERSION}`,
            { limit: '100', archived, ...(after ? { after } : {}) },
            c,
          )
          for (const o of page.results ?? []) owners.push({ id: String(o.id), name: [o.firstName, o.lastName].filter(Boolean).join(' ') || null, email: o.email ?? null, archived: archived === 'true' })
          after = page.paging?.next?.after ?? null
        } while (after)
      }
      let props: SourceCatalog['properties']
      if (how?.properties) {
        const read = async (object: string) => {
          const b = await call<{ results?: HubSpotProperty[] }>(`/crm/properties/${HUBSPOT_API_VERSION}/${object}`, {}, c)
          if (!Array.isArray(b.results)) throw new SourceError('source_bad_response', false)
          return properties(b.results)
        }
        const contacts = await read('contacts')
        // Lead HubSpotu je kontakt ve fázi lead, vlastnosti má stejné (ADR-160).
        props = { accounts: await read('companies'), contacts, leads: contacts, deals: await read('deals') }
      }
      return {
        ...(props ? { properties: props } : {}),
        accountId: String(account.portalId),
        currency: account.companyCurrency ?? null,
        dealPipelines: ((deals.results ?? []) as Parameters<typeof pipeline>[0][]).map(pipeline),
        // Jedna pipeline leadů: kontakty ve fázi lead podle stavu leadu. Stav bez hodnoty má prázdný popisek, UI ho pojmenuje.
        leadPipelines: [
          {
            id: LEAD_LIFECYCLE_STAGE,
            label: status.label ?? 'hs_lead_status',
            archived: false,
            stages: [
              ...options.map((o) => ({ id: o.value!, label: o.label ?? o.value!, archived: !!o.hidden, closed: null, won: null, probability: null })),
              { id: LEAD_STATUS_EMPTY, label: '', archived: false, closed: null, won: null, probability: null },
            ],
          },
        ],
        owners,
      }
    },

    async readPage(object: ImportObject, cursor: string | null, options: ReadOptions): Promise<SourcePage> {
      const c: OutboundCall = { signal: options.signal, pool: 'bulk', ...(options.deadline !== undefined ? { deadline: options.deadline } : {}) }
      if (object === 'accounts') {
        const cp = options.customProperties?.accounts ?? []
        const b = await list('companies', cursor, [...new Set([...(options.icoProperty ? [options.icoProperty] : []), ...cp])], c)
        return { records: b.results.map((o) => ({ kind: 'accounts', object: 'companies', id: String(o.id), ownerId: owner(o), name: text(o.properties.name), ico: options.icoProperty ? text(o.properties[options.icoProperty]) : null, ...customOf(o, cp) })), next: next(b) }
      }
      // Kontakty a leady čtou stejný seznam kontaktů a dělí ho podle fáze životního cyklu (ADR-160). Seznam kontaktů
      // filtrovat neumí a vyhledávání má nižší limity a strop počtu výsledků, proto se kontakty čtou dvakrát.
      if (object === 'contacts') {
        const cp = options.customProperties?.contacts ?? []
        const lp = options.localeProperties?.contacts ?? null
        const b = await list('contacts', cursor, [...cp, ...(lp ? [lp] : [])], c)
        return {
          records: b.results
            .filter((o) => !isLead(o))
            .map((o) => ({ kind: 'contacts', object: 'contacts', id: String(o.id), ownerId: owner(o), firstName: text(o.properties.firstname), lastName: text(o.properties.lastname), email: text(o.properties.email), phone: phone(o), links: links(o), ...(lp ? { locale: text(o.properties[lp]) } : {}), ...customOf(o, cp) })),
          next: next(b),
        }
      }
      if (object === 'leads') {
        const cp = options.customProperties?.leads ?? []
        const lp = options.localeProperties?.leads ?? null
        const b = await list('contacts', cursor, [...cp, ...(lp ? [lp] : [])], c)
        return {
          records: b.results.filter(isLead).map((o) => {
            const l = links(o)
            return {
              kind: 'leads',
              object: 'contacts',
              id: String(o.id),
              ownerId: owner(o),
              pipelineId: LEAD_LIFECYCLE_STAGE,
              stageId: text(o.properties.hs_lead_status) ?? LEAD_STATUS_EMPTY,
              links: { accounts: l.accounts, contacts: [], deals: [], leads: [] },
              person: { firstName: text(o.properties.firstname), lastName: text(o.properties.lastname), email: text(o.properties.email), phone: phone(o), companyName: text(o.properties.company) },
              converted: null,
              ...(lp ? { locale: text(o.properties[lp]) } : {}),
              ...customOf(o, cp),
            }
          }),
          next: next(b),
        }
      }
      if (object === 'deals') {
        const cp = options.customProperties?.deals ?? []
        const b = await list('deals', cursor, cp, c)
        return {
          records: b.results.map((o) => ({
            kind: 'deals',
            object: 'deals',
            id: String(o.id),
            ownerId: owner(o),
            name: text(o.properties.dealname),
            amount: text(o.properties.amount),
            currency: text(o.properties.deal_currency_code),
            closeDate: hubspotTime(o.properties.closedate)?.toISOString().slice(0, 10) ?? null,
            pipelineId: text(o.properties.pipeline),
            stageId: text(o.properties.dealstage),
            closed: null,
            won: null,
            links: links(o),
            ...customOf(o, cp),
          })),
          next: next(b),
        }
      }
      if (object === 'tasks') {
        const b = await list('tasks', cursor, [], c)
        return {
          records: b.results.map((o) => ({ kind: 'tasks', object: 'tasks', id: String(o.id), ownerId: owner(o), title: text(o.properties.hs_task_subject), dueAt: hubspotTime(o.properties.hs_timestamp), open: o.properties.hs_task_status !== 'COMPLETED', links: links(o) })),
          next: next(b),
        }
      }
      // Aktivity jsou čtyři objekty HubSpotu za sebou. Kurzor nese objekt a token stránky, například emails|abc.
      const [type, after] = cursor ? (cursor.split('|', 2) as [ActivityType, string]) : [ACTIVITY_TYPES[0], '']
      if (!ACTIVITY_TYPES.includes(type)) throw new SourceError('source_bad_response', false)
      const b = await list(type, after || null, [], c)
      const following = next(b)
      const index = ACTIVITY_TYPES.indexOf(type)
      const nextCursor = following ? `${type}|${following}` : index + 1 < ACTIVITY_TYPES.length ? `${ACTIVITY_TYPES[index + 1]}|` : null
      return { records: b.results.map((o) => activity(type, o)), next: nextCursor }
    },
  }
}
