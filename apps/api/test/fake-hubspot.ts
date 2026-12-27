import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

// Falešný server HubSpot podle tvarů odpovědí z dokumentace developers.hubspot.com ve verzi API 2026-09:
// seznam objektů s results a paging.next.after, vazby v associations.<typ>.results s id a type, pipeline s fázemi a metadata,
// vlastníci, údaje účtu, hlavičky limitu X-HubSpot-RateLimit-* a odpověď 429 s policyName. Skutečné API se nevolá.

export type FakeObject = { id: string; properties: Record<string, string | null>; associations?: Record<string, { id: string; type?: string }[]> }
export type FakePipeline = { id: string; label: string; archived?: boolean; stages: { id: string; label: string; archived?: boolean; metadata?: Record<string, string> }[] }
export type FakeOption = { label: string; value: string; hidden?: boolean; displayOrder?: number }
export type FakeOwner = { id: string; firstName?: string; lastName?: string; email?: string; archived?: boolean }
// Naplánovaná odpověď pro cestu: status, tělo a hlavičky. Spotřebuje se při prvním volání, které cestu obsahuje.
export type Scripted = { pathIncludes: string; status: number; body?: unknown; headers?: Record<string, string> }

export type FakeHubSpot = {
  url: string
  token: string
  portalId: number
  currency: string
  objects: Record<string, FakeObject[]>
  dealPipelines: FakePipeline[]
  // Možnosti vlastnosti hs_lead_status kontaktu (stavy leadu, ADR-160).
  leadStatuses: FakeOption[]
  owners: FakeOwner[]
  // Vlastnosti objektů pro mapování vlastních polí (ADR-204) podle objektu (companies, contacts, deals).
  properties: Record<string, { name: string; label: string; type: string; hidden?: boolean; options?: FakeOption[] }[]>
  pageSize: number
  scripted: Scripted[]
  // Hlavičky limitu, které server pošle s každou odpovědí.
  rateHeaders: Record<string, string>
  requests: { path: string; query: Record<string, string>; authorization: string | undefined }[]
  // Volá se před odpovědí na každý požadavek, například pro přerušení běhu uprostřed.
  onRequest: ((path: string, query: Record<string, string>) => void) | null
  close(): Promise<void>
}

const VERSION = '2026-09'

export async function startFakeHubSpot(init: Partial<Pick<FakeHubSpot, 'objects' | 'dealPipelines' | 'leadStatuses' | 'owners' | 'pageSize' | 'properties'>> = {}): Promise<FakeHubSpot> {
  const state: Omit<FakeHubSpot, 'url' | 'close'> = {
    token: 'pat-eu1-test-token',
    portalId: 4242,
    currency: 'CZK',
    objects: init.objects ?? {},
    dealPipelines: init.dealPipelines ?? [],
    leadStatuses: init.leadStatuses ?? [],
    owners: init.owners ?? [],
    properties: init.properties ?? {},
    pageSize: init.pageSize ?? 100,
    scripted: [],
    rateHeaders: { 'X-HubSpot-RateLimit-Interval-Milliseconds': '10000', 'X-HubSpot-RateLimit-Max': '190', 'X-HubSpot-RateLimit-Remaining': '180', 'X-HubSpot-RateLimit-Daily': '625000', 'X-HubSpot-RateLimit-Daily-Remaining': '600000' },
    requests: [],
    onRequest: null,
  }
  const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...state.rateHeaders, ...headers })
    res.end(body === undefined ? '' : JSON.stringify(body))
  }
  const error = (res: ServerResponse, status: number, category: string) => send(res, status, { status: 'error', message: category, correlationId: 'c0ffee00-0000-4000-8000-000000000000', category })

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const query = Object.fromEntries(url.searchParams)
    state.requests.push({ path: url.pathname, query, authorization: req.headers.authorization })
    state.onRequest?.(url.pathname, query)
    const scripted = state.scripted.findIndex((s) => url.pathname.includes(s.pathIncludes))
    if (scripted >= 0) {
      const s = state.scripted.splice(scripted, 1)[0]!
      return send(res, s.status, s.body, s.headers)
    }
    if (req.headers.authorization !== `Bearer ${state.token}`) return error(res, 401, 'INVALID_AUTHENTICATION')
    if (url.pathname === `/account-info/${VERSION}/details`) return send(res, 200, { portalId: state.portalId, accountType: 'STANDARD', timeZone: 'Europe/Prague', companyCurrency: state.currency, additionalCurrencies: ['EUR'], utcOffset: '+01:00', utcOffsetMilliseconds: 3600000, uiDomain: 'app-eu1.hubspot.com', dataHostingLocation: 'eu1' })
    if (url.pathname === `/crm/pipelines/${VERSION}/deals`) return send(res, 200, { results: state.dealPipelines.map(withTimes) })
    if (url.pathname === `/crm/properties/${VERSION}/contacts/hs_lead_status`)
      return send(res, 200, { name: 'hs_lead_status', label: 'Lead Status', type: 'enumeration', fieldType: 'radio', groupName: 'sales_properties', hidden: false, options: state.leadStatuses.map((o, i) => ({ hidden: false, displayOrder: i, ...o })) })
    const prop = new RegExp(`^/crm/properties/${VERSION}/([a-z_]+)$`).exec(url.pathname)
    if (prop) return send(res, 200, { results: (state.properties[prop[1]!] ?? []).map((p) => ({ groupName: 'info', fieldType: 'text', archived: false, hidden: false, ...p })) })
    if (url.pathname === `/crm/owners/${VERSION}`) {
      const archived = query.archived === 'true'
      const all = state.owners.filter((o) => !!o.archived === archived).map((o) => ({ ...o, archived, userId: Number(o.id), type: 'PERSON', teams: [] }))
      return send(res, 200, page(all, query))
    }
    const m = new RegExp(`^/crm/objects/${VERSION}/([a-z_]+)$`).exec(url.pathname)
    if (m) {
      if (query.archived === 'true') return send(res, 200, { results: [] })
      const wanted = (query.associations ?? '').split(',').filter(Boolean)
      const rows = (state.objects[m[1]!] ?? []).map((o) => ({
        id: o.id,
        properties: o.properties,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
        archived: false,
        ...(wanted.length ? { associations: Object.fromEntries(wanted.filter((w) => o.associations?.[w]?.length).map((w) => [w, { results: o.associations![w]! }])) } : {}),
      }))
      return send(res, 200, page(rows, query))
    }
    return error(res, 404, 'OBJECT_NOT_FOUND')
  })
  const page = <T>(all: T[], query: Record<string, string>) => {
    const size = Math.min(Number(query.limit ?? 10), state.pageSize)
    const start = query.after ? Number(query.after) : 0
    const results = all.slice(start, start + size)
    const after = start + size < all.length ? String(start + size) : null
    return { results, ...(after ? { paging: { next: { after, link: `?after=${after}` } } } : {}) }
  }
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as AddressInfo).port
  return Object.assign(state, {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  })
}

function withTimes(p: FakePipeline) {
  return {
    ...p,
    archived: !!p.archived,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    displayOrder: 0,
    stages: p.stages.map((s, i) => ({ ...s, archived: !!s.archived, displayOrder: i, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', writePermissions: 'CRM_PERMISSIONS_ENFORCEMENT' })),
  }
}
