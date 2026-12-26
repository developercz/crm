import { describe, expect, it } from 'vitest'
import { ApiError } from '../src/api/client'
import type { CurrencyConversion, Report, ReportCatalog, ReportResult } from '../src/api/types'
import { fakeApi } from './fakeApi'
import { periodRange } from './fakeReports'

const REPORTS = ['crm:reports:read', 'crm:reports:write', 'crm:deals:read', 'crm:accounts:read', 'crm:contacts:read', 'crm:activities:read', 'crm:users:read']

// Klíč idempotence posílá klient u každého POST, operace bez Idempotency-Key ho ignorují.
const key = () => ({ idempotencyKey: crypto.randomUUID() })

const failure = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    return e as ApiError
  }
  throw new Error('volání mělo selhat')
}

// Ukázka reportů pro stavbu obrazovek R3 nad daty v paměti (ADR-183 až ADR-186). Tvar podle kontraktu v1.47.
describe('ukázka reportů (fakeApi)', () => {
  it('katalog z kontraktu zúžený podle oprávnění a zapnutých modulů', async () => {
    const fake = fakeApi({ permissions: REPORTS })
    const catalog = await fake.api.get<ReportCatalog>('/v1/reports/catalog')
    expect(catalog.entities.map((e) => e.entity)).toEqual(['account', 'contact', 'deal', 'activity'])
    expect(catalog.time_zone).toBe('Europe/Prague')
    expect(catalog.limits).toEqual({ max_rows: 5000, statement_timeout_ms: 10000 })
    const deal = catalog.entities.find((e) => e.entity === 'deal')!
    expect(deal.fields.find((f) => f.key === 'amount')).toMatchObject({ type: 'money', aggregations: ['sum', 'avg', 'min', 'max'], groupable: false })
    expect(deal.fields.find((f) => f.key === 'created_at')!.periods).toEqual(['day', 'week', 'month', 'quarter', 'year'])
    const off = fakeApi({ permissions: REPORTS, disabledModules: ['activities'] })
    expect((await off.api.get<ReportCatalog>('/v1/reports/catalog')).entities.map((e) => e.entity)).not.toContain('activity')
    expect((await failure(fakeApi({ permissions: ['crm:deals:read'] }).api.get('/v1/reports/catalog'))).status).toBe(403)
  })

  it('souhrn podle fáze v rozsahu přihlášené s přepočtem EUR kurzem ukázky a celkovým součtem', async () => {
    const fake = fakeApi({ permissions: REPORTS })
    const r = await fake.api.post<ReportResult>('/v1/reports/preview', { definition: { entity: 'deal', kind: 'summary', groupings: [{ field: 'stage_id' }], aggregates: [{ function: 'count' }, { function: 'sum', field: 'amount' }] } }, key())
    expect(r.columns.map((c) => [c.key, c.role, c.type])).toEqual([['group_1', 'group', 'ref'], ['agg_1', 'aggregate', 'count'], ['agg_2', 'aggregate', 'money']])
    // Jana vlastní Servis (vyhráno), Rozšíření úložiště v EUR a Servisní smlouvu, Licence a Školení patří jiným.
    expect(r.total!.cells[1]).toBe(3)
    const eur = fake.fx.get('/v1/currency-conversion', { amount: '9800.00', from: 'EUR', to: 'CZK', date: r.today }) as CurrencyConversion
    const expected = (BigInt(eur.result.amount.replace('.', '')) + 4_000_000n + 21_000_000n).toString()
    expect(r.total!.cells[2]).toEqual({ amount: `${expected.slice(0, -2)}.${expected.slice(-2)}`, currency: 'CZK' })
    expect(r.currency).toMatchObject({ mode: 'legal_entity', target: 'CZK', converted: true })
    expect(r.rows.map((row) => [(row.cells[0] as { label: string }).label, row.cells[1]])).toEqual([['Jednání', 2], ['Vyhráno', 1]])
  })

  it('tabulka, operátory, strop řádků a období', async () => {
    const fake = fakeApi({ permissions: REPORTS })
    const preview = (definition: object, filters?: object[]) => fake.api.post<ReportResult>('/v1/reports/preview', { definition, ...(filters ? { filters } : {}) }, key())
    const names = async (filters: object[]) => (await preview({ entity: 'deal', kind: 'tabular', columns: ['name', 'amount'], filters, sort: [{ field: 'name', direction: 'asc' }] })).rows.map((r) => r.cells[0])
    expect(await names([])).toEqual(['Rozšíření úložiště', 'Servis', 'Servisní smlouva 2027'])
    expect(await names([{ field: 'currency', operator: 'eq', value: 'EUR' }])).toEqual(['Rozšíření úložiště'])
    expect(await names([{ field: 'name', operator: 'contains', value: 'SERVIS' }])).toEqual(['Servis', 'Servisní smlouva 2027'])
    expect(await names([{ field: 'status', operator: 'in', value: ['won'] }])).toEqual(['Servis'])
    expect(await names([{ field: 'amount', operator: 'gt', value: '100000' }])).toEqual(['Servisní smlouva 2027'])
    expect(await names([{ field: 'closed_at', operator: 'is_empty' }])).toEqual(['Rozšíření úložiště', 'Servisní smlouva 2027'])
    const limited = await preview({ entity: 'deal', kind: 'tabular', columns: ['name'], limit: 2, aggregates: [{ function: 'count' }] })
    expect([limited.rows.length, limited.truncated, limited.total!.cells[1]]).toEqual([2, true, 3])
    const tabAmount = await preview({ entity: 'deal', kind: 'tabular', columns: ['amount'], filters: [{ field: 'currency', operator: 'eq', value: 'EUR' }] })
    expect(tabAmount.rows[0]!.cells[0]).toEqual({ amount: '9800.00', currency: 'EUR' })
    expect(periodRange('2026-12-25', 'week', 0)).toEqual({ from: '2026-12-21', to: '2026-12-28' })
    const bad = await failure(preview({ entity: 'deal', kind: 'summary', groupings: [{ field: 'created_at' }], aggregates: [{ function: 'count' }] }))
    expect([bad.status, bad.problem.errors?.[0]?.field]).toEqual([422, 'definition.groupings.0.period'])
    expect((await failure(preview({ entity: 'lead', kind: 'summary', aggregates: [{ function: 'count' }] }))).status).toBe(403)
  })

  it('uložení, viditelnost, spuštění s filtrem dashboardu, osobní údaj ve filtru a archivace', async () => {
    const fake = fakeApi({ permissions: REPORTS })
    const personal = await failure(fake.api.post('/v1/reports', { name: 'Eva', visibility: 'private', definition: { entity: 'contact', kind: 'tabular', columns: ['last_name'], filters: [{ field: 'last_name', operator: 'eq', value: 'Malá' }] } }, key()))
    expect([personal.status, personal.problem.errors?.[0]?.field]).toEqual([422, 'definition.filters.0.value'])
    expect((await failure(fake.api.post('/v1/reports', { name: 'Firma', visibility: 'company', definition: { entity: 'deal', kind: 'summary', aggregates: [{ function: 'count' }] } }, key()))).status).toBe(403)
    const saved = await fake.api.post<Report>('/v1/reports', { name: 'Podle vlastníka', visibility: 'private', definition: { entity: 'deal', kind: 'summary', groupings: [{ field: 'owner_id' }], aggregates: [{ function: 'count' }] } }, key())
    expect(saved).toMatchObject({ visibility: 'private', status: 'active', version: 1, created_by: fake.SELF })
    expect((await fake.api.get<{ items: Report[] }>('/v1/reports')).items.map((r) => r.id)).toEqual([saved.id])
    const run = await fake.api.post<ReportResult>(`/v1/reports/${saved.id}/run`, { filters: [{ field: 'status', operator: 'eq', value: 'won' }] }, key())
    expect(run.rows.map((r) => r.cells)).toEqual([[{ id: fake.SELF, label: 'Jana Nováková' }, 1]])
    const renamed = await fake.api.patch<Report>(`/v1/reports/${saved.id}`, { name: 'Moje' }, { ifMatch: 1, ...key() })
    expect(renamed.version).toBe(2)
    expect((await failure(fake.api.patch(`/v1/reports/${saved.id}`, { name: 'X' }, { ifMatch: 1, ...key() }))).status).toBe(412)
    await fake.api.post(`/v1/reports/${saved.id}/archive`, undefined, { ifMatch: 2, ...key() })
    expect((await failure(fake.api.post(`/v1/reports/${saved.id}/run`, {}, key()))).status).toBe(409)
    const disabled = fakeApi({ permissions: REPORTS, disabledModules: ['reports'] })
    expect((await failure(disabled.api.get('/v1/reports/catalog'))).status).toBe(503)
  })
  it('filtr přes odkaz podle kontraktu v1.44: katalog nabízí odkazy, rozsah dat odkazované entity a osobní údaj přes odkaz', async () => {
    const fake = fakeApi({ permissions: REPORTS, foreignAccount: true })
    const catalog = await fake.api.get<ReportCatalog>('/v1/reports/catalog')
    const through = catalog.entities.flatMap((e) => e.fields.filter((f) => f.filter_through).map((f) => `${e.entity}.${f.key}`))
    // Leady ani úkoly REPORTS nečte, odkazy na ně katalog nenabídne.
    expect(through).toEqual(['contact.account_id', 'deal.account_id', 'deal.primary_contact_id', 'activity.account_id', 'activity.contact_id', 'activity.deal_id'])
    const preview = (filters: object[]) => fake.api.post<ReportResult>('/v1/reports/preview', { definition: { entity: 'deal', kind: 'tabular', columns: ['name'], filters, sort: [{ field: 'name', direction: 'asc' }] } }, key())
    const names = async (filters: object[]) => (await preview(filters)).rows.map((r) => r.cells[0])
    expect(await names([])).toEqual(['Rozšíření úložiště', 'Servis', 'Servisní smlouva 2027'])
    // Firmu 06 vlastní kolega: Janin obchod u ní nesplní žádnou podmínku přes firmu, ani negaci.
    expect(await names([{ field: 'account_id', ref_field: 'status', operator: 'eq', value: 'active' }])).toEqual(['Servis', 'Servisní smlouva 2027'])
    expect(await names([{ field: 'account_id', ref_field: 'status', operator: 'ne', value: 'archived' }])).toEqual(['Servis', 'Servisní smlouva 2027'])
    expect(await names([{ field: 'account_id', ref_field: 'name', operator: 'eq', value: 'Firma 06' }])).toEqual([])
    expect(await names([{ field: 'account_id', ref_field: 'ico', operator: 'is_not_empty' }])).toEqual(['Servis'])
    const personal = await failure(preview([{ field: 'primary_contact_id', ref_field: 'last_name', operator: 'eq', value: 'Malá' }]))
    expect([personal.status, personal.problem.errors?.[0]?.field]).toEqual([422, 'definition.filters.0.operator'])
    const notThrough = await failure(preview([{ field: 'stage_id', ref_field: 'name', operator: 'eq', value: 'x' }]))
    expect([notThrough.status, notThrough.problem.errors?.[0]?.field]).toEqual([422, 'definition.filters.0.ref_field'])
    // Bez oprávnění k odkazované entitě 403.
    const noLeads = fakeApi({ permissions: [...REPORTS, 'crm:tasks:read'] })
    const denied = await failure(noLeads.api.post('/v1/reports/preview', { definition: { entity: 'task', kind: 'tabular', columns: ['title'], filters: [{ field: 'lead_id', ref_field: 'source', operator: 'eq', value: 'web' }] } }, key()))
    expect(denied.status).toBe(403)
  })
})
