import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ApiError, type Api, type Query } from '../src/api/client'
import type { Account, Contact, Deal, DealHistoryEntry, Lead, Pipeline, User } from '../src/api/types'

export const MESSAGES: Record<string, string> = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../i18n/messages/cs-CZ.json'), 'utf8'))

const ME = '00000000-0000-4000-8000-000000000001'
const OTHER = '00000000-0000-4000-8000-000000000002'

export type Call = { method: string; path: string; query?: Query; body?: unknown; opts?: unknown }

// API v paměti pro testy obrazovek. Odpovídá tvarem kontraktu, chyby jsou problem+json jako z API.
export function fakeApi(opts: { permissions?: string[] } = {}) {
  const calls: Call[] = []
  const user: User = {
    id: ME,
    display_name: 'Jana Nováková',
    roles: ['sales'],
    permissions: opts.permissions ?? ['crm:accounts:read', 'crm:accounts:write', 'crm:contacts:read', 'crm:deals:read', 'crm:users:read'],
    locale: null,
    effective_locale: 'cs-CZ',
  }
  const users: User[] = [user, { id: OTHER, display_name: 'Petr Svoboda', roles: ['sales'] }]
  const accounts: Account[] = Array.from({ length: 60 }, (_, i) => ({ id: `10000000-0000-4000-8000-${String(i).padStart(12, '0')}`, name: `Firma ${String(i).padStart(2, '0')}`, ico: i === 0 ? '12345678' : null, erp_id: null, dic: null, owner_id: ME, status: 'active', version: 1 }))
  const contacts: Contact[] = [
    { id: '20000000-0000-4000-8000-000000000001', account_id: accounts[0]!.id, first_name: 'Eva', last_name: 'Malá', email: 'eva@firma.cz', phone: null, owner_id: ME, master_source: 'crm', status: 'active', erasure_pending: false, anonymized_at: null, version: 1 },
    { id: '20000000-0000-4000-8000-000000000002', account_id: null, first_name: 'Karel', last_name: 'Zámek', email: null, phone: '+420777000111', owner_id: ME, master_source: 'eshop', status: 'active', erasure_pending: true, anonymized_at: null, version: 1 },
  ]
  const S = (n: number) => `40000000-0000-4000-8000-00000000000${n}`
  const pipeline: Pipeline = {
    id: '50000000-0000-4000-8000-000000000001',
    name: 'Prodej',
    version: 1,
    stages: [
      { id: S(1), name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10, gates: [] },
      { id: S(2), name: 'Nabídka', probability: 0.4, forecast_category: 'best_case', order: 20, gates: [{ process_type: 'discount_approval', required_outcome: 'approved' }] },
      { id: S(3), name: 'Jednání', probability: 0.7, forecast_category: 'commit', order: 30, gates: [] },
      { id: S(4), name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 40, is_won: true },
      { id: S(5), name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 50, is_lost: true },
    ],
  }
  const deal = (id: string, name: string, extra: Partial<Deal> = {}): Deal => ({
    id, name, account_id: accounts[0]!.id, account_name: 'Firma 00', pipeline_id: pipeline.id, stage_id: S(1), status: 'open',
    amount: { amount: '125000.00', currency: 'CZK' }, probability: 0.1, forecast_category: 'pipeline', expected_close_date: '2026-12-15',
    owner_id: ME, on_hold: false, on_hold_until: null, closed_at: null, actual_amount: null, loss_reason_code: null, loss_note: null,
    list_amount: null, discount_percent: null, version: 1, ...extra,
  })
  const deals: Deal[] = [
    deal('30000000-0000-4000-8000-000000000001', 'Licence'),
    deal('30000000-0000-4000-8000-000000000002', 'Servis', { stage_id: S(4), status: 'won', amount: { amount: '40000.00', currency: 'CZK' }, expected_close_date: '2026-11-30', closed_at: '2026-11-30', actual_amount: { amount: '40000.00', currency: 'CZK' }, forecast_category: 'closed', probability: 1 }),
  ]
  const history = new Map<string, DealHistoryEntry[]>()
  const L = (n: number) => `60000000-0000-4000-8000-00000000000${n}`
  const lead = (id: string, extra: Partial<Lead>): Lead => ({
    id, first_name: 'Jan', last_name: 'Nový', company_name: 'Delta s.r.o.', email: 'jan@delta.cz', phone: null, source: 'web', status: 'new', owner_id: ME,
    first_response_due_at: '2026-01-01T09:00:00Z', erasure_pending: false, anonymized_at: null, merged_into_id: null, disqualification_reason_code: null,
    disqualification_note: null, converted_account_id: null, converted_contact_id: null, converted_deal_id: null, version: 1, ...extra,
  })
  const leads: Lead[] = [
    lead(L(1), {}),
    lead(L(2), { first_name: 'Petra', last_name: 'Kvalitní', company_name: 'Omega a.s.', status: 'qualified', first_response_due_at: '2099-01-01T09:00:00Z' }),
    lead(L(3), { first_name: 'Ota', last_name: 'Odmítnutý', status: 'disqualified', disqualification_reason_code: 'lost' }),
  ]
  const OPEN = ['new', 'contacted', 'qualified']
  const LEAD_TRANSITIONS: Record<string, string[]> = { new: ['contacted', 'qualified', 'disqualified'], contacted: ['qualified', 'disqualified'], qualified: ['disqualified'], disqualified: ['new'] }
  // Jednorázové chyby pro další volání dané operace.
  const failNext = new Map<string, ApiError>()
  const problem = (status: number, slug: string, title: string, errors?: { field: string; message: string }[]) =>
    new ApiError(status, { type: `https://crm.example.cz/problems/${slug}`, title, status, ...(errors ? { errors } : {}) })
  const page = <T extends { id: string }>(items: T[], q: Query = {}) => {
    const start = q.cursor ? items.findIndex((x) => x.id === q.cursor) + 1 : 0
    const limit = Number(q.limit ?? 50)
    const slice = items.slice(start, start + limit)
    return { items: slice, next_cursor: start + limit < items.length ? slice.at(-1)!.id : null }
  }

  // Zjednodušená pravidla přechodu podle DealStageChange. Brány a podmínky skutečně kontroluje API, tady jen tvar odpovědí.
  const changeStage = (id: string, b: { stage_id: string; closed_at?: string; loss_reason_code?: string; reason?: string }, ifMatch: number) => {
    const d = deals.find((x) => x.id === id)!
    if (ifMatch !== d.version) throw problem(412, 'precondition-failed', 'Verze neodpovídá If-Match')
    const to = pipeline.stages.find((s) => s.id === b.stage_id)!
    const from = pipeline.stages.find((s) => s.id === d.stage_id)!
    const toStatus = to.is_won ? 'won' : to.is_lost ? 'lost' : 'open'
    if (d.status !== 'open' && !b.reason) throw problem(422, 'validation', 'Neplatný požadavek', [{ field: 'reason', message: 'Důvod je povinný' }])
    if (to.is_lost && !b.loss_reason_code) throw problem(422, 'validation', 'Neplatný požadavek', [{ field: 'loss_reason_code', message: 'Důvod prohry je povinný' }])
    if (toStatus === 'open' && to.order > from.order && (to.gates ?? []).length) {
      throw problem(409, 'invalid-transition', 'Přechod není povolen', [{ field: 'gates', message: 'Chybí schválení slevy' }])
    }
    Object.assign(d, {
      stage_id: to.id,
      status: toStatus,
      probability: to.probability,
      closed_at: toStatus === 'open' ? null : (b.closed_at ?? null),
      actual_amount: toStatus === 'won' ? d.amount : null,
      loss_reason_code: toStatus === 'lost' ? b.loss_reason_code : null,
      version: d.version + 1,
    })
    const entries = history.get(id) ?? []
    entries.push({ id: entries.length + 1, occurred_at: '2026-12-03T09:00:00Z', actor_id: ME, change_type: toStatus === 'open' ? (from.is_won || from.is_lost ? 'reopened' : 'stage_changed') : 'closed', cause: 'user', from_stage_id: from.id, to_stage_id: to.id, transient: false })
    history.set(id, entries)
    return { ...d }
  }

  const api: Api = {
    async get<T>(path: string, query?: Query) {
      calls.push({ method: 'GET', path, ...(query ? { query } : {}) })
      const fail = failNext.get(`GET ${path}`)
      if (fail) {
        failNext.delete(`GET ${path}`)
        throw fail
      }
      if (path === '/v1/users/me') return user as T
      if (path === '/v1/users') return { items: users } as T
      if (path.startsWith('/v1/i18n/messages/')) return { locale: 'cs-CZ', messages: MESSAGES, missing_keys: [], version: 0 } as T
      if (path === '/v1/settings/policies') return { values: { company_timezone: 'Europe/Prague', deal_reopen_enabled: true }, defaults: {}, version: 1 } as T
      if (path === '/v1/pipelines') return { items: [pipeline] } as T
      if (path === '/v1/settings/reason-codes') {
        const codes = [
          { list: 'deal_loss', code: 'price', label: 'Cena', active: true, order: 1 },
          { list: 'deal_loss', code: 'out_sold', label: 'Konkurence', active: true, order: 2 },
          { list: 'lead_disqualification', code: 'lost', label: 'Ztracený zájem', active: true, order: 1 },
          { list: 'lead_disqualification', code: 'cannot_contact', label: 'Nelze kontaktovat', active: true, order: 2 },
        ]
        return { items: codes.filter((c) => c.list === query?.list) } as T
      }
      if (path === '/v1/leads') return page(leads.filter((l) => (query?.active === undefined || OPEN.includes(l.status) === query.active) && (!query?.status || l.status === query.status)), query) as T
      const lm = path.match(/^\/v1\/leads\/([^/]+)$/)
      if (lm) {
        const l = leads.find((x) => x.id === lm[1])
        if (!l) throw problem(404, 'not-found', 'Záznam neexistuje nebo k němu nemáte přístup')
        return { ...l } as T
      }
      if (path === '/v1/processes') return { items: query?.parent_id === L(2) ? [{ id: '70000000-0000-4000-8000-000000000001', type: 'presales', status: 'completed' }] : [], next_cursor: null } as T
      if (path === '/v1/accounts') return page(accounts.filter((a) => !query?.q || a.name.includes(String(query.q)) || a.ico === query.q), query) as T
      if (path === '/v1/search') {
        // Zjednodušená shoda pro testy obrazovek, skutečné pravidlo shody testuje API.
        const q = String(query?.q).toLowerCase()
        const limit = Number(query?.limit ?? 5)
        const found = accounts.filter((a) => a.name.toLowerCase().includes(q))
        const contactHits = contacts.filter((c) => (c.last_name ?? '').toLowerCase().includes(q))
        const groups = [
          { type: 'account', items: found.slice(0, limit).map((a) => ({ id: a.id, type: 'account', title: a.name, subtitle: a.ico ?? null, status: a.status })), has_more: found.length > limit },
          { type: 'contact', items: contactHits.map((c) => ({ id: c.id, type: 'contact', title: `${c.first_name} ${c.last_name}`, subtitle: c.email ?? null, status: c.status })), has_more: false },
        ].filter((g) => !query?.type || g.type === query.type)
        return { groups } as T
      }
      if (path === '/v1/contacts') {
        const q = String(query?.q ?? '').toLowerCase()
        return page(contacts.filter((c) => (!query?.account_id || c.account_id === query.account_id) && (!q || (c.last_name ?? '').toLowerCase().startsWith(q) || c.email === q)), query) as T
      }
      const cm = path.match(/^\/v1\/contacts\/([^/]+)$/)
      if (cm) {
        const c = contacts.find((x) => x.id === cm[1])
        if (!c) throw problem(404, 'not-found', 'Záznam neexistuje nebo k němu nemáte přístup')
        return { ...c } as T
      }
      if (path === '/v1/deals') return page(deals.filter((d) => (!query?.account_id || d.account_id === query.account_id) && (!query?.status || d.status === query.status)), query) as T
      const h = path.match(/^\/v1\/deals\/(.+)\/history$/)
      if (h) return { items: history.get(h[1]!) ?? [], next_cursor: null } as T
      const dm = path.match(/^\/v1\/deals\/([^/]+)$/)
      if (dm) {
        const d = deals.find((x) => x.id === dm[1])
        if (!d) throw problem(404, 'not-found', 'Záznam neexistuje nebo k němu nemáte přístup')
        return { ...d } as T
      }
      const m = path.match(/^\/v1\/accounts\/(.+)$/)
      if (m) {
        const a = accounts.find((x) => x.id === m[1])
        if (!a) throw problem(404, 'not-found', 'Záznam neexistuje nebo k němu nemáte přístup')
        return { ...a } as T
      }
      throw new Error(`fakeApi: GET ${path}`)
    },
    async post<T>(path: string, body: unknown, o: unknown) {
      calls.push({ method: 'POST', path, body, opts: o })
      const fail = failNext.get(`POST ${path}`)
      if (fail) {
        failNext.delete(`POST ${path}`)
        throw fail
      }
      if (path === '/v1/leads') {
        const b = body as Partial<Lead>
        // Lead jen s údaji z požadavku, bez výchozích hodnot vzorového leadu.
        const { company_name: _company, first_name: _first, ...base } = lead(L(9), { email: null })
        const created: Lead = { ...base, ...b }
        leads.unshift(created)
        return { lead: { ...created }, duplicate_candidate_ids: ['60000000-0000-4000-8000-000000000001'] } as T
      }
      const ls = path.match(/^\/v1\/leads\/(.+)\/(status|convert)$/)
      if (ls) {
        const l = leads.find((x) => x.id === ls[1])!
        if ((o as { ifMatch: number }).ifMatch !== l.version) throw problem(412, 'precondition-failed', 'Verze neodpovídá If-Match')
        if (ls[2] === 'convert') {
          const b = body as { account_id?: string; contact_id?: string; create_deal?: boolean }
          Object.assign(l, { status: 'converted', converted_account_id: b.account_id ?? accounts[0]!.id, converted_contact_id: b.contact_id ?? contacts[0]!.id, converted_deal_id: b.create_deal ? deals[0]!.id : null, version: l.version + 1 })
          return { lead: { ...l }, account_id: l.converted_account_id, contact_id: l.converted_contact_id, deal_id: l.converted_deal_id } as T
        }
        const b = body as { status: string; reason_code?: string }
        if (!(LEAD_TRANSITIONS[l.status] ?? []).includes(b.status)) throw problem(409, 'invalid-transition', 'Přechod není povolen')
        if (b.status === 'disqualified' && !b.reason_code) throw problem(422, 'validation', 'Neplatný požadavek', [{ field: 'reason_code', message: 'Důvod je povinný' }])
        Object.assign(l, { status: b.status, disqualification_reason_code: b.status === 'disqualified' ? b.reason_code : null, version: l.version + 1 })
        return { ...l } as T
      }
      if (path === '/v1/contacts') {
        const c: Contact = { id: '20000000-0000-4000-8000-000000000099', status: 'active', version: 1, master_source: 'crm', erasure_pending: false, anonymized_at: null, ...(body as object) }
        contacts.unshift(c)
        return { ...c } as T
      }
      const am = path.match(/^\/v1\/contacts\/(.+)\/archive$/)
      if (am) {
        const c = contacts.find((x) => x.id === am[1])!
        if ((o as { ifMatch: number }).ifMatch !== c.version) throw problem(412, 'precondition-failed', 'Verze neodpovídá If-Match')
        Object.assign(c, { status: 'archived', version: c.version + 1 })
        return { ...c } as T
      }
      if (path === '/v1/deals') {
        const b = body as { name: string; account_id: string; pipeline_id: string; stage_id: string; amount: Deal['amount']; owner_id: string }
        const created = deal('30000000-0000-4000-8000-000000000099', b.name, { ...b, account_name: accounts.find((a) => a.id === b.account_id)?.name ?? null })
        deals.unshift(created)
        return { ...created } as T
      }
      const hm = path.match(/^\/v1\/deals\/(.+)\/hold$/)
      if (hm) {
        const d = deals.find((x) => x.id === hm[1])!
        if ((o as { ifMatch: number }).ifMatch !== d.version) throw problem(412, 'precondition-failed', 'Verze neodpovídá If-Match')
        const b = body as { on_hold: boolean; on_hold_until?: string }
        Object.assign(d, { on_hold: b.on_hold, on_hold_until: b.on_hold ? b.on_hold_until : null, version: d.version + 1 })
        return { ...d } as T
      }
      const sm = path.match(/^\/v1\/deals\/(.+)\/stage$/)
      if (sm) return changeStage(sm[1]!, body as { stage_id: string; closed_at?: string; loss_reason_code?: string; reason?: string }, (o as { ifMatch: number }).ifMatch) as T
      if (path === '/v1/accounts') {
        const b = body as { name: string; ico?: string; owner_id: string }
        const a: Account = { id: '10000000-0000-4000-8000-999999999999', name: b.name, ico: b.ico ?? null, erp_id: null, dic: null, owner_id: b.owner_id, status: 'active', version: 1 }
        accounts.unshift(a)
        return a as T
      }
      throw new Error(`fakeApi: POST ${path}`)
    },
    async patch<T>(path: string, body: unknown, o: { ifMatch: number }) {
      calls.push({ method: 'PATCH', path, body, opts: o })
      const fail = failNext.get(`PATCH ${path}`)
      if (fail) {
        failNext.delete(`PATCH ${path}`)
        throw fail
      }
      const l = leads.find((x) => `/v1/leads/${x.id}` === path)
      if (l) {
        if (o.ifMatch !== l.version) throw problem(412, 'precondition-failed', 'Verze neodpovídá If-Match')
        Object.assign(l, body, { version: l.version + 1 })
        return { ...l } as T
      }
      const c = contacts.find((x) => `/v1/contacts/${x.id}` === path)
      if (c) {
        if (o.ifMatch !== c.version) throw problem(412, 'precondition-failed', 'Verze neodpovídá If-Match')
        Object.assign(c, body, { version: c.version + 1 })
        return { ...c } as T
      }
      const d = deals.find((x) => `/v1/deals/${x.id}` === path)
      if (d) {
        if (o.ifMatch !== d.version) throw problem(412, 'precondition-failed', 'Verze neodpovídá If-Match')
        Object.assign(d, body, { version: d.version + 1 })
        return { ...d } as T
      }
      const a = accounts.find((x) => `/v1/accounts/${x.id}` === path)!
      if (o.ifMatch !== a.version) throw problem(412, 'precondition-failed', 'Verze neodpovídá If-Match')
      Object.assign(a, body, { version: a.version + 1 })
      return { ...a } as T
    },
    async put<T>(): Promise<T> {
      throw new Error('fakeApi: PUT')
    },
  }
  return { api, calls, accounts, contacts, deals, leads, failNext, problem, ME, OTHER }
}
