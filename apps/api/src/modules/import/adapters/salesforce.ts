import { sign } from 'node:crypto'
import type { SalesforceSourceConfig } from '../../../platform/config.js'
import type { OutboundCall, OutboundGateway } from '../../../platform/outbound.js'
import { CsvError, csvRecords } from './csv.js'
import { SourceError, type CatalogCall, type ImportAdapter, type ImportObject, type ReadOptions, type SourceCatalog, type SourceLinks, type SourcePage, type SourceProperty, type SourcePropertyObject, type SourceRecord } from './types.js'

// Adaptér Salesforce (ADR-143, C7). Přihlášení tokem OAuth 2.0 JWT bearer aplikace pro externí klienty s certifikátem,
// bez interaktivního přihlášení a bez sdíleného tajemství. Token platí za integračního uživatele jen pro čtení.
// Data čte přes Bulk API 2.0: úloha dotazu SOQL, opakované čtení stavu a výsledky CSV po částech s hlavičkou
// Sforce-Locator. Katalog (fáze, stavy leadu, uživatelé, fronty) čte přes REST dotaz, je malý.
// Ověřeno v dokumentaci developer.salesforce.com a help.salesforce.com k 21. 12. 2026, neověřené údaje
// jsou v docs/provoz/import-dat.md.

// Počet záznamů jedné části výsledků. Jedna část je jedna stránka a jedna transakce běhu importu.
const RESULT_PAGE = 500
const SERVER_ERROR_RETRIES = 3
// Jak dlouho jedno čtení stránky čeká na dokončení úlohy dotazu. Nedokončená úloha vrátí prázdnou stránku se stejnou
// úlohou v kurzoru a další průchod čeká znovu. Lease pracovníka tak pokryje i čekání.
const POLL_BUDGET_MS = 15_000
const POLL_MAX_DELAY_MS = 5_000
// Platnost podepsaného tvrzení JWT. Salesforce toleruje rozdíl hodin tři minuty.
const ASSERTION_SECONDS = 180

// Volání jdou přes bránu odchozích volání (ADR-163). Rezerva denního limitu běhu min_remaining_api_requests zůstává
// v adaptéru, protože platí pro běh, ne pro firmu (ADR-160, C7), a klouzavé denní okno nemá pevný konec.
export type SalesforceOptions = SalesforceSourceConfig & {
  requestTimeoutMs: number
  outbound: OutboundGateway
  pollBudgetMs?: number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  now?: () => number
}

type Row = Record<string, string | null>
// custom je druh záznamu pro vlastnosti z mapování vlastních polí (ADR-204). Plán s vlastnostmi je vždy ověří proti describe.
type Plan = { sobject: string; operation: 'query' | 'queryAll'; soql: (o: ReadOptions, fields: Set<string> | null) => string; describe: boolean; custom?: SourcePropertyObject; toRecord: (r: Row, o: ReadOptions) => SourceRecord }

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

const base64url = (b: Buffer | string) => Buffer.from(b).toString('base64url')

const text = (v: string | null | undefined) => {
  const t = v?.trim()
  return t ? t : null
}

// Id Salesforce v 18znakové podobě. 15znakové id dostane kontrolní příponu podle velikosti písmen, takže vazby a původ
// mají vždy stejný tvar bez ohledu na to, v jaké podobě id zdroj vrátil.
export function salesforceId18(v: string | null | undefined): string | null {
  const id = text(v)
  if (!id) return null
  if (id.length === 18) return id
  if (id.length !== 15 || !/^[A-Za-z0-9]{15}$/.test(id)) return id
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ012345'
  let suffix = ''
  for (let block = 0; block < 3; block++) {
    let n = 0
    for (let i = 0; i < 5; i++) if (/[A-Z]/.test(id[block * 5 + i]!)) n |= 1 << i
    suffix += alphabet[n]
  }
  return id + suffix
}

// Čas ve tvaru ISO 8601. Salesforce posílá posun i bez dvojtečky (+0000), datum bez času je půlnoc UTC.
export function salesforceTime(v: string | null | undefined): Date | null {
  const t = text(v)
  if (!t) return null
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(t) ? `${t}T00:00:00Z` : t.replace(/([+-]\d{2})(\d{2})$/, '$1:$2')
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? null : d
}

const date = (v: string | null | undefined) => {
  const t = text(v)
  return t && /^\d{4}-\d{2}-\d{2}$/.test(t) ? t : (salesforceTime(t)?.toISOString().slice(0, 10) ?? null)
}
const bool = (v: string | null | undefined) => (v === 'true' ? true : v === 'false' ? false : null)
const ids = (...values: (string | null | undefined)[]) => [...new Set(values.map(salesforceId18).filter((x): x is string => !!x))]
// Bulk API 2.0 nepodporuje vazby rodiče na potomky ani složená pole, proto jen jednoduchá pole záznamu.
// Pole se ve výběru neopakují, protože vlastnost z mapování smí být i pole, které adaptér čte sám.
const select = (fields: string[], sobject: string, where: string[]) => `SELECT ${[...new Set(fields)].join(', ')} FROM ${sobject}${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`
const customFields = (o: ReadOptions, object: SourcePropertyObject) => o.customProperties?.[object] ?? []
// Vlastnost jazyka komunikace z mapování (ADR-253). Salesforce standardní pole jazyka u Contact ani Lead nemá.
const localeField = (o: ReadOptions, object: 'contacts' | 'leads') => o.localeProperties?.[object] ?? null
const localeFields = (o: ReadOptions, object: 'contacts' | 'leads') => (localeField(o, object) ? [localeField(o, object)!] : [])
const localeOf = (r: Row, o: ReadOptions, object: 'contacts' | 'leads'): { locale?: string | null } => (localeField(o, object) ? { locale: text(r[localeField(o, object)!]) } : {})
const customOf = (r: Row, o: ReadOptions, object: SourcePropertyObject): { custom?: Record<string, string | null> } => {
  const names = customFields(o, object)
  return names.length ? { custom: Object.fromEntries(names.map((n) => [n, text(r[n])])) } : {}
}
// Pole IČO zadává admin v mapování. Do SOQL smí jen platný název pole, jinak by šlo dotaz rozšířit.
const SOQL_FIELD = /^[A-Za-z][A-Za-z0-9_]{0,79}$/

// Polymorfní vazby WhoId (kontakt nebo lead) a WhatId (firma, obchod a další objekty). Id se vloží ke všem druhům,
// které vazba může znamenat, a modul import cíl najde podle uloženého původu s objektem, ne podle předpony id.
function whoWhat(r: Row): SourceLinks {
  return { contacts: ids(r.WhoId), leads: ids(r.WhoId), accounts: ids(r.WhatId, r.AccountId), deals: ids(r.WhatId) }
}

const base = (object: string, r: Row) => ({ object, id: salesforceId18(r.Id)!, ownerId: salesforceId18(r.OwnerId) })

function taskKind(subtype: string | null): 'call' | 'email' | 'note' {
  if (subtype === 'Call') return 'call'
  if (subtype === 'Email' || subtype === 'ListEmail') return 'email'
  return 'note'
}

const PLANS: Record<ImportObject, Plan[]> = {
  accounts: [
    {
      sobject: 'Account',
      operation: 'query',
      describe: true,
      // Osobní firmy (Person Accounts) se bez rozhodnutí vlastníka nepřevádějí (zadání C7.5).
      custom: 'accounts',
      soql: (o, f) => select(['Id', 'Name', 'OwnerId', ...(o.icoProperty ? [o.icoProperty] : []), ...customFields(o, 'accounts')], 'Account', f?.has('IsPersonAccount') ? ['IsPersonAccount = false'] : []),
      toRecord: (r, o) => ({ kind: 'accounts', ...base('Account', r), name: text(r.Name), ico: o.icoProperty ? text(r[o.icoProperty]) : null, ...customOf(r, o, 'accounts') }),
    },
  ],
  contacts: [
    {
      sobject: 'Contact',
      operation: 'query',
      describe: true,
      custom: 'contacts',
      soql: (o, f) => select(['Id', 'FirstName', 'LastName', 'Email', 'Phone', 'MobilePhone', 'AccountId', 'OwnerId', ...customFields(o, 'contacts'), ...localeFields(o, 'contacts')], 'Contact', f?.has('IsPersonAccount') ? ['IsPersonAccount = false'] : []),
      toRecord: (r, o) => ({
        kind: 'contacts',
        ...base('Contact', r),
        firstName: text(r.FirstName),
        lastName: text(r.LastName),
        email: text(r.Email),
        phone: text(r.Phone) ?? text(r.MobilePhone),
        links: { accounts: ids(r.AccountId), contacts: [], deals: [], leads: [] },
        ...localeOf(r, o, 'contacts'),
        ...customOf(r, o, 'contacts'),
      }),
    },
  ],
  leads: [
    {
      // Převedené leady se čtou také, adaptér z nich udělá jen odkaz na kontakt, firmu a obchod (ADR-143).
      sobject: 'Lead',
      operation: 'query',
      describe: false,
      custom: 'leads',
      soql: (o) =>
        select(['Id', 'FirstName', 'LastName', 'Company', 'Email', 'Phone', 'MobilePhone', 'Status', 'OwnerId', 'IsConverted', 'ConvertedContactId', 'ConvertedAccountId', 'ConvertedOpportunityId', ...customFields(o, 'leads'), ...localeFields(o, 'leads')], 'Lead', []),
      toRecord: (r, o) => ({
        kind: 'leads',
        ...base('Lead', r),
        pipelineId: LEAD_PIPELINE,
        stageId: text(r.Status),
        links: { accounts: [], contacts: [], deals: [], leads: [] },
        person: { firstName: text(r.FirstName), lastName: text(r.LastName), email: text(r.Email), phone: text(r.Phone) ?? text(r.MobilePhone), companyName: text(r.Company) },
        converted: r.IsConverted === 'true' ? { contactId: salesforceId18(r.ConvertedContactId), accountId: salesforceId18(r.ConvertedAccountId), dealId: salesforceId18(r.ConvertedOpportunityId) } : null,
        ...localeOf(r, o, 'leads'),
        ...customOf(r, o, 'leads'),
      }),
    },
  ],
  deals: [
    {
      // Výchozí rozsah jsou otevřené obchody (ADR-146). Měna záznamu jen v organizaci s více měnami (CurrencyIsoCode).
      sobject: 'Opportunity',
      operation: 'query',
      describe: true,
      custom: 'deals',
      soql: (o, f) => select(['Id', 'Name', 'Amount', 'CloseDate', 'StageName', 'IsClosed', 'IsWon', 'AccountId', 'OwnerId', ...(f?.has('CurrencyIsoCode') ? ['CurrencyIsoCode'] : []), ...customFields(o, 'deals')], 'Opportunity', ['IsClosed = false']),
      toRecord: (r, o) => ({
        kind: 'deals',
        ...base('Opportunity', r),
        name: text(r.Name),
        amount: text(r.Amount),
        currency: text(r.CurrencyIsoCode),
        closeDate: date(r.CloseDate),
        pipelineId: DEAL_PIPELINE,
        stageId: text(r.StageName),
        closed: bool(r.IsClosed),
        won: bool(r.IsWon),
        links: { accounts: ids(r.AccountId), contacts: [], deals: [], leads: [] },
        ...customOf(r, o, 'deals'),
      }),
    },
  ],
  activities: [
    {
      // Uzavřené úkoly jsou zaznamenané hovory, e-maily a poznámky. Aktivity starší než rok Salesforce archivuje a API
      // je vrací jen přes queryAll, ten vrací i smazané, proto IsDeleted = false. Datum aktivity je ActivityDate,
      // bez něj datum vytvoření, stejně jako u pravidla archivace.
      sobject: 'Task',
      operation: 'queryAll',
      describe: false,
      soql: (o) =>
        select(['Id', 'Subject', 'Description', 'ActivityDate', 'CreatedDate', 'TaskSubtype', 'CallDurationInSeconds', 'WhoId', 'WhatId', 'AccountId', 'OwnerId'], 'Task', [
          'IsDeleted = false',
          'IsClosed = true',
          `(ActivityDate >= ${o.activitiesSince} OR (ActivityDate = null AND CreatedDate >= ${o.activitiesSince}T00:00:00Z))`,
        ]),
      toRecord: (r) => {
        const seconds = Number(r.CallDurationInSeconds)
        return {
          kind: 'activities',
          ...base('Task', r),
          activityKind: taskKind(text(r.TaskSubtype)),
          occurredAt: salesforceTime(r.ActivityDate) ?? salesforceTime(r.CreatedDate),
          subject: text(r.Subject),
          body: text(r.Description),
          durationSeconds: r.CallDurationInSeconds && Number.isInteger(seconds) && seconds >= 0 ? seconds : null,
          links: whoWhat(r),
        }
      },
    },
    {
      // Schůzky. Kopie události pro pozvané (IsChild) a hlavní záznam opakované řady (IsRecurrence) se nepřevádějí,
      // jednotlivé výskyty řady jsou samostatné události.
      sobject: 'Event',
      operation: 'queryAll',
      describe: false,
      soql: (o) =>
        select(['Id', 'Subject', 'Description', 'StartDateTime', 'EndDateTime', 'DurationInMinutes', 'ActivityDate', 'WhoId', 'WhatId', 'AccountId', 'OwnerId'], 'Event', [
          'IsDeleted = false',
          'IsChild = false',
          'IsRecurrence = false',
          `ActivityDate >= ${o.activitiesSince}`,
        ]),
      toRecord: (r) => {
        const start = salesforceTime(r.StartDateTime)
        const end = salesforceTime(r.EndDateTime)
        const minutes = Number(r.DurationInMinutes)
        const durationSeconds = r.DurationInMinutes && Number.isInteger(minutes) && minutes >= 0 ? minutes * 60 : start && end && end > start ? Math.round((end.getTime() - start.getTime()) / 1000) : null
        return { kind: 'activities', ...base('Event', r), activityKind: 'meeting', occurredAt: start ?? salesforceTime(r.ActivityDate), subject: text(r.Subject), body: text(r.Description), durationSeconds, links: whoWhat(r) }
      },
    },
  ],
  tasks: [
    {
      // Otevřené úkoly (ADR-146). Termín je ActivityDate bez času, jako půlnoc UTC.
      sobject: 'Task',
      operation: 'queryAll',
      describe: false,
      soql: () => select(['Id', 'Subject', 'ActivityDate', 'IsClosed', 'WhoId', 'WhatId', 'AccountId', 'OwnerId'], 'Task', ['IsDeleted = false', 'IsClosed = false', 'IsRecurrence = false']),
      toRecord: (r) => ({ kind: 'tasks', ...base('Task', r), title: text(r.Subject), dueAt: salesforceTime(r.ActivityDate), open: r.IsClosed !== 'true', links: whoWhat(r) }),
    },
  ],
}

// Salesforce má jednu sadu fází obchodu (pole StageName) a jednu sadu stavů leadu (pole Status). Pipeline zdroje jsou
// proto jen dvě pevné, prodejní procesy podle typu záznamu jen omezují výběr fází a adaptér je nerozlišuje.
export const DEAL_PIPELINE = 'Opportunity'
export const LEAD_PIPELINE = 'Lead'

// Kurzor: krok plánu druhu záznamů, id úlohy dotazu a lokátor další části výsledků. Bez úlohy se úloha teprve založí,
// lokátor prázdný znamená první část výsledků. Kurzor nenese osobní údaje.
type Cursor = { step: number; jobId: string | null; locator: string | null }
const formatCursor = (c: Cursor) => `sf1:${c.step}:${c.jobId ?? ''}:${c.locator ? encodeURIComponent(c.locator) : ''}`
function parseCursor(raw: string | null): Cursor {
  if (raw === null) return { step: 0, jobId: null, locator: null }
  const m = /^sf1:(\d+):([A-Za-z0-9]*):([A-Za-z0-9%._~-]*)$/.exec(raw)
  if (!m) throw new SourceError('source_bad_response', false)
  return { step: Number(m[1]), jobId: m[2] || null, locator: m[3] ? decodeURIComponent(m[3]) : null }
}

type QueryResult<T> = { records?: T[]; done?: boolean; nextRecordsUrl?: string }
type Limits = { DailyApiRequests?: { Max?: number; Remaining?: number } }

export function salesforceAdapter(opts: SalesforceOptions): ImportAdapter {
  const sleep = opts.sleep ?? defaultSleep
  const now = opts.now ?? Date.now
  const pollBudget = opts.pollBudgetMs ?? POLL_BUDGET_MS
  const dataPath = `/services/data/v${opts.apiVersion}`
  let session: { token: string; instance: URL } | null = null
  // Zbývající denní volání podle hlavičky Sforce-Limit-Info poslední odpovědi, null dokud ji zdroj neposlal.
  let lastRemaining: number | null = null

  // Odpověď 429 a 503 s Retry-After zapíše brána do sdíleného čekání pro všechny pody, odstup 1, 2 a 4 s řídí adaptér.
  async function send(url: URL, init: RequestInit, c: OutboundCall): Promise<Response> {
    let failures = 0
    for (;;) {
      let res: Response
      try {
        res = await opts.outbound.fetch({ ...c, system: 'salesforce', scope: 'salesforce', url, init: { ...init, redirect: 'error' }, timeoutMs: opts.requestTimeoutMs })
      } catch (e) {
        if (c.signal.aborted || !(e instanceof Error) || !['TimeoutError', 'TypeError'].includes(e.name)) throw e
        if (++failures > SERVER_ERROR_RETRIES) throw new SourceError(e.name === 'TimeoutError' ? 'source_timeout' : 'source_unavailable', true)
        await sleep(1000 * 2 ** (failures - 1), c.signal)
        continue
      }
      if (res.status >= 500 || res.status === 429) {
        await res.body?.cancel()
        if (++failures > SERVER_ERROR_RETRIES) throw new SourceError('source_unavailable', true)
        await sleep(1000 * 2 ** (failures - 1), c.signal)
        continue
      }
      return res
    }
  }

  // Tvrzení JWT podepsané RS256: iss id klienta, sub uživatelské jméno, aud přihlašovací server, exp za tři minuty.
  function assertion(): string {
    const header = base64url(JSON.stringify({ alg: 'RS256' }))
    const claims = base64url(JSON.stringify({ iss: opts.clientId, sub: opts.username, aud: opts.audience, exp: Math.floor(now() / 1000) + ASSERTION_SECONDS }))
    const signature = sign('RSA-SHA256', Buffer.from(`${header}.${claims}`), opts.privateKey)
    return `${header}.${claims}.${base64url(signature)}`
  }

  // Přístupový token z koncového bodu My Domain. Tok JWT bearer obnovovací token nevydává, nový se získá novým tvrzením.
  async function authenticate(c: OutboundCall) {
    const res = await send(
      new URL('/services/oauth2/token', opts.loginUrl),
      { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: assertion() }).toString() },
      c,
    )
    // Odmítnuté tvrzení (invalid_grant, invalid_client) je 400. Text odpovědi se nepředává (ADR-142).
    if (res.status === 400 || res.status === 401) {
      await res.body?.cancel()
      throw new SourceError('source_unauthorized', false)
    }
    if (res.status === 403) {
      await res.body?.cancel()
      throw new SourceError('source_forbidden', false)
    }
    if (!res.ok) {
      await res.body?.cancel()
      throw new SourceError('source_bad_response', false)
    }
    const body = (await res.json().catch(() => null)) as { access_token?: string; instance_url?: string } | null
    if (!body?.access_token || !body.instance_url) throw new SourceError('source_bad_response', false)
    let instance: URL
    try {
      instance = new URL(body.instance_url)
    } catch {
      throw new SourceError('source_bad_response', false)
    }
    // Token se posílá jen na adresu se stejným původem jako přihlášení nebo na hostitele Salesforce přes https.
    const login = new URL(opts.loginUrl)
    const trusted = instance.origin === login.origin || (instance.protocol === 'https:' && /\.(salesforce|force)\.com$/.test(instance.hostname))
    if (!trusted) throw new SourceError('source_bad_response', false)
    session = { token: body.access_token, instance }
  }

  // Volání API instance. Prošlý token (401) se jednou obnoví. Vyčerpaný denní limit je 403 s REQUEST_LIMIT_EXCEEDED.
  async function call(method: 'GET' | 'POST', path: string, init: { query?: Record<string, string>; json?: unknown; accept?: string; notFound?: 'source_job_expired' }, c: OutboundCall): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      if (!session) await authenticate(c)
      const url = new URL(path, session!.instance)
      for (const [k, v] of Object.entries(init.query ?? {})) url.searchParams.set(k, v)
      const headers: Record<string, string> = { Authorization: `Bearer ${session!.token}`, Accept: init.accept ?? 'application/json' }
      if (init.json !== undefined) headers['Content-Type'] = 'application/json'
      const res = await send(url, { method, headers, ...(init.json !== undefined ? { body: JSON.stringify(init.json) } : {}) }, c)
      const usage = /api-usage=(\d+)\/(\d+)/.exec(res.headers.get('sforce-limit-info') ?? '')
      if (usage) lastRemaining = Number(usage[2]) - Number(usage[1])
      if (res.status === 401 && attempt === 0) {
        await res.body?.cancel()
        session = null
        continue
      }
      if (res.ok) return res
      const errors = (await res.json().catch(() => null)) as { errorCode?: string }[] | null
      const code = Array.isArray(errors) ? errors[0]?.errorCode : undefined
      if (res.status === 401) throw new SourceError('source_unauthorized', false)
      if (res.status === 403) throw new SourceError(code === 'REQUEST_LIMIT_EXCEEDED' ? 'source_daily_limit' : 'source_forbidden', false)
      if (res.status === 404 && init.notFound) throw new SourceError(init.notFound, false)
      if (res.status === 400) throw new SourceError('source_query_rejected', false)
      throw new SourceError('source_bad_response', false)
    }
  }

  async function json<T>(method: 'GET' | 'POST', path: string, init: Parameters<typeof call>[2], c: OutboundCall): Promise<T> {
    const body = await (await call(method, path, init, c)).json().catch(() => null)
    if (!body || typeof body !== 'object') throw new SourceError('source_bad_response', false)
    return body as T
  }

  // REST dotaz SOQL se stránkováním přes nextRecordsUrl. Jen pro malý katalog.
  async function query<T>(soql: string, c: OutboundCall): Promise<T[]> {
    const out: T[] = []
    let page = await json<QueryResult<T>>('GET', `${dataPath}/query`, { query: { q: soql } }, c)
    for (;;) {
      if (!Array.isArray(page.records)) throw new SourceError('source_bad_response', false)
      out.push(...page.records)
      if (page.done !== false || !page.nextRecordsUrl) return out
      if (!page.nextRecordsUrl.startsWith(`${dataPath}/query/`)) throw new SourceError('source_bad_response', false)
      page = await json<QueryResult<T>>('GET', page.nextRecordsUrl, {}, c)
    }
  }

  // Rezerva denního limitu (zadání C7.4). Před založením úlohy se čtou limity organizace, mezi tím stačí hlavička
  // Sforce-Limit-Info z odpovědí. Prostředek limitů vyžaduje oprávnění View Setup and Configuration.
  async function ensureReserve(options: ReadOptions, c: OutboundCall, fresh: boolean) {
    if (options.minRemainingApiRequests === null) return
    if (fresh) {
      const limits = await json<Limits>('GET', `${dataPath}/limits`, {}, c)
      const remaining = limits.DailyApiRequests?.Remaining
      if (typeof remaining !== 'number') throw new SourceError('source_bad_response', false)
      lastRemaining = remaining
    }
    if (lastRemaining !== null && lastRemaining < options.minRemainingApiRequests) throw new SourceError('source_api_reserve', false)
  }

  type DescribedField = { name?: string; label?: string; type?: string; picklistValues?: { value?: string; label?: string; active?: boolean }[] }
  async function described(sobject: string, c: OutboundCall): Promise<DescribedField[]> {
    const d = await json<{ fields?: DescribedField[] }>('GET', `${dataPath}/sobjects/${sobject}/describe`, {}, c)
    if (!Array.isArray(d.fields)) throw new SourceError('source_bad_response', false)
    return d.fields
  }
  async function describedFields(sobject: string, c: OutboundCall): Promise<Set<string>> {
    return new Set((await described(sobject, c)).map((f) => f.name).filter((n): n is string => !!n))
  }
  // Vlastnosti pro mapování na vlastní pole (ADR-204). Složená pole (adresa, poloha) Bulk API nečte, proto se nenabízejí.
  async function sourceProperties(sobject: string, c: OutboundCall): Promise<SourceProperty[]> {
    return (await described(sobject, c))
      .filter((f) => f.name && SOQL_FIELD.test(f.name) && !['address', 'location', 'base64'].includes(f.type ?? ''))
      .map((f) => ({ name: f.name!, label: f.label ?? f.name!, type: f.type ?? 'string', options: (f.picklistValues ?? []).filter((v) => v.value && v.active !== false).map((v) => ({ value: v.value!, label: v.label ?? v.value! })) }))
      .sort((a, b) => a.label.localeCompare(b.label, 'cs'))
  }

  async function createJob(plan: Plan, options: ReadOptions, c: OutboundCall): Promise<string> {
    const locale = plan.custom === 'contacts' || plan.custom === 'leads' ? localeFields(options, plan.custom) : []
    const custom = [...(plan.custom ? customFields(options, plan.custom) : []), ...locale]
    const fields = plan.describe || custom.length ? await describedFields(plan.sobject, c) : null
    // Vlastnosti z mapování (vlastní pole i jazyk) musí být platný název pole viditelný integračnímu uživateli, jinak by úloha selhala až ve zdroji.
    if (custom.some((n) => !SOQL_FIELD.test(n) || !fields!.has(n))) throw new SourceError('source_query_rejected', false)
    if (plan.sobject === 'Account' && options.icoProperty) {
      // Pole IČO musí existovat a být integračnímu uživateli viditelné, jinak by úloha selhala až ve zdroji.
      if (!SOQL_FIELD.test(options.icoProperty) || !fields!.has(options.icoProperty)) throw new SourceError('source_query_rejected', false)
    }
    const job = await json<{ id?: string }>('POST', `${dataPath}/jobs/query`, { json: { operation: plan.operation, query: plan.soql(options, fields), contentType: 'CSV', columnDelimiter: 'COMMA', lineEnding: 'LF' } }, c)
    if (!job.id || !/^[A-Za-z0-9]{15,18}$/.test(job.id)) throw new SourceError('source_bad_response', false)
    return job.id
  }

  // Čeká na dokončení úlohy nejvýš pollBudget. Selhaná nebo přerušená úloha běh ukončí (zadání C7.4).
  async function waitForJob(jobId: string, c: OutboundCall): Promise<boolean> {
    let waited = 0
    let delay = 1000
    for (;;) {
      const job = await json<{ state?: string }>('GET', `${dataPath}/jobs/query/${jobId}`, { notFound: 'source_job_expired' }, c)
      if (job.state === 'JobComplete') return true
      if (job.state === 'Failed' || job.state === 'Aborted') throw new SourceError('source_job_failed', false)
      if (job.state !== 'UploadComplete' && job.state !== 'InProgress') throw new SourceError('source_bad_response', false)
      if (waited + delay > pollBudget) return false
      await sleep(delay, c.signal)
      waited += delay
      delay = Math.min(delay * 2, POLL_MAX_DELAY_MS)
    }
  }

  async function results(jobId: string, locator: string | null, c: OutboundCall): Promise<{ rows: Row[]; next: string | null }> {
    const res = await call('GET', `${dataPath}/jobs/query/${jobId}/results`, { query: { maxRecords: String(RESULT_PAGE), ...(locator ? { locator } : {}) }, accept: 'text/csv', notFound: 'source_job_expired' }, c)
    const header = res.headers.get('sforce-locator')
    const csv = await res.text()
    if (header === null) throw new SourceError('source_bad_response', false)
    try {
      return { rows: csvRecords(csv).records, next: header === 'null' || header === '' ? null : header }
    } catch (e) {
      if (e instanceof CsvError) throw new SourceError('source_bad_response', false)
      throw e
    }
  }

  return {
    source: 'salesforce',
    objectNames: { accounts: 'Account', contacts: 'Contact', deals: 'Opportunity', leads: 'Lead' },

    async catalog(signal, how?: CatalogCall): Promise<SourceCatalog> {
      const c: OutboundCall = { signal, pool: how?.pool ?? 'bulk', ...(how?.deadline !== undefined ? { deadline: how.deadline } : {}) }
      const [org] = await query<{ Id?: string; DefaultCurrencyIsoCode?: string | null }>('SELECT Id, DefaultCurrencyIsoCode FROM Organization', c)
      if (!org?.Id) throw new SourceError('source_bad_response', false)
      const stages = await query<{ ApiName: string; MasterLabel: string | null; IsActive: boolean; IsClosed: boolean; IsWon: boolean; DefaultProbability: number | null }>(
        'SELECT ApiName, MasterLabel, IsActive, IsClosed, IsWon, DefaultProbability, SortOrder FROM OpportunityStage ORDER BY SortOrder',
        c,
      )
      // Převedené stavy leadu se nemapují, převedený lead se nepřevádí jako lead, jen jako odkaz (ADR-143).
      const statuses = await query<{ ApiName: string; MasterLabel: string | null; IsConverted: boolean }>('SELECT ApiName, MasterLabel, IsConverted, SortOrder FROM LeadStatus ORDER BY SortOrder', c)
      const users = await query<{ Id: string; Name: string | null; Email: string | null; IsActive: boolean }>('SELECT Id, Name, Email, IsActive FROM User ORDER BY Name', c)
      // Vlastníkem leadu a úkolu může být fronta.
      const queues = await query<{ Id: string; Name: string | null; Email: string | null }>("SELECT Id, Name, Email FROM Group WHERE Type = 'Queue' ORDER BY Name", c)
      const props = how?.properties
        ? { accounts: await sourceProperties('Account', c), contacts: await sourceProperties('Contact', c), leads: await sourceProperties('Lead', c), deals: await sourceProperties('Opportunity', c) }
        : undefined
      return {
        ...(props ? { properties: props } : {}),
        accountId: salesforceId18(org.Id)!,
        currency: org.DefaultCurrencyIsoCode ?? null,
        dealPipelines: [
          {
            id: DEAL_PIPELINE,
            label: DEAL_PIPELINE,
            archived: false,
            stages: stages.map((s) => ({
              id: s.ApiName,
              label: s.MasterLabel ?? s.ApiName,
              archived: !s.IsActive,
              closed: !!s.IsClosed,
              won: !!s.IsWon,
              probability: typeof s.DefaultProbability === 'number' ? Math.min(1, Math.max(0, s.DefaultProbability / 100)) : null,
            })),
          },
        ],
        leadPipelines: [{ id: LEAD_PIPELINE, label: LEAD_PIPELINE, archived: false, stages: statuses.filter((s) => !s.IsConverted).map((s) => ({ id: s.ApiName, label: s.MasterLabel ?? s.ApiName, archived: false, closed: false, won: null, probability: null })) }],
        owners: [
          ...users.map((u) => ({ id: salesforceId18(u.Id)!, name: u.Name ?? null, email: u.Email ?? null, archived: !u.IsActive })),
          ...queues.map((q) => ({ id: salesforceId18(q.Id)!, name: q.Name ?? null, email: q.Email ?? null, archived: false })),
        ],
      }
    },

    async readPage(object: ImportObject, rawCursor: string | null, options: ReadOptions): Promise<SourcePage> {
      const plans = PLANS[object]
      const cursor = parseCursor(rawCursor)
      const plan = plans[cursor.step]
      if (!plan) throw new SourceError('source_bad_response', false)
      const c: OutboundCall = { signal: options.signal, pool: 'bulk', ...(options.deadline !== undefined ? { deadline: options.deadline } : {}) }
      let jobId = cursor.jobId
      await ensureReserve(options, c, !jobId)
      if (!jobId) jobId = await createJob(plan, options, c)
      if (!(await waitForJob(jobId, c))) return { records: [], next: formatCursor({ step: cursor.step, jobId, locator: null }) }
      const page = await results(jobId, cursor.locator, c)
      const records = page.rows.map((r) => {
        if (!r.Id) throw new SourceError('source_bad_response', false)
        return plan.toRecord(r, options)
      })
      const next = page.next ? formatCursor({ step: cursor.step, jobId, locator: page.next }) : cursor.step + 1 < plans.length ? formatCursor({ step: cursor.step + 1, jobId: null, locator: null }) : null
      return { records, next }
    },
  }
}
