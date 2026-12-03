import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ApiError, type Api, type Query } from '../src/api/client'
import type { Account, Contact, Deal, User } from '../src/api/types'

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
  const contacts: Contact[] = [{ id: '20000000-0000-4000-8000-000000000001', account_id: accounts[0]!.id, first_name: 'Eva', last_name: 'Malá', email: 'eva@firma.cz', phone: null, status: 'active', version: 1 }]
  const deals: Deal[] = [{ id: '30000000-0000-4000-8000-000000000001', account_id: accounts[0]!.id, name: 'Licence', status: 'open', stage_id: '40000000-0000-4000-8000-000000000001', amount: { amount: '125000.00', currency: 'CZK' }, expected_close_date: '2026-12-15', version: 1 }]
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
      if (path === '/v1/settings/policies') return { values: { company_timezone: 'Europe/Prague' } } as T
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
      if (path === '/v1/contacts') return page(contacts.filter((c) => c.account_id === query?.account_id), query) as T
      if (path === '/v1/deals') return page(deals.filter((d) => d.account_id === query?.account_id), query) as T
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
      const a = accounts.find((x) => `/v1/accounts/${x.id}` === path)!
      if (o.ifMatch !== a.version) throw problem(412, 'precondition-failed', 'Verze neodpovídá If-Match')
      Object.assign(a, body, { version: a.version + 1 })
      return { ...a } as T
    },
    async put<T>(): Promise<T> {
      throw new Error('fakeApi: PUT')
    },
  }
  return { api, calls, accounts, failNext, problem, ME, OTHER }
}
