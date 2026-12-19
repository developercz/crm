import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createSearchModule } from '../src/modules/search/index.js'
import type { ModuleDefinition, RequestContext } from '../src/platform/modules.js'
import { contract, createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const SALES = randomUUID()
const OTHER = randomUUID()

type Group = { type: string; items: { id: string; title: string; subtitle: string | null; status: string }[]; has_more: boolean }

describe.skipIf(!DATABASE_URL)('globální hledání (ADR-112)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  const req = (method: string, url: string, who: string, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })
  const search = async (q: string, who = 'sales', extra = '') => {
    const res = await req('GET', `/v1/search?q=${encodeURIComponent(q)}${extra}`, who)
    expect(res.statusCode).toBe(200)
    expect(contract.validateSchema('SearchResults', res.json())).toEqual([])
    return res.json().groups as Group[]
  }
  const titles = (groups: Group[], type: string) => groups.find((g) => g.type === type)?.items.map((i) => i.title)

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    auth.sales = `Bearer ${await t.token(SALES, ['sales'])}`
    auth.other = `Bearer ${await t.token(OTHER, ['sales'])}`
    auth.admin = `Bearer ${await t.token(randomUUID(), ['admin'])}`
    auth.service = `Bearer ${await t.token(randomUUID(), ['service'])}`
    for (const who of ['sales', 'other', 'admin', 'service']) await req('GET', '/v1/users/me', who)

    const acc = (await req('POST', '/v1/accounts', 'sales', { name: 'Šťastná Strojírna', ico: '27082440', owner_id: SALES })).json()
    await req('POST', '/v1/accounts', 'sales', { name: 'Nová Šťastná', owner_id: SALES })
    await req('POST', '/v1/accounts', 'other', { name: 'Šťastný cizinec', owner_id: OTHER })
    const created = [
      await req('POST', '/v1/contacts', 'sales', { first_name: 'Jan', last_name: 'Novák', email: 'jan.novak@stastna.cz', phone: '+420602123456', owner_id: SALES, account_id: acc.id }),
      await req('POST', '/v1/leads', 'sales', { first_name: 'Eva', last_name: 'Malá', company_name: 'Šťastné pekárny', source: 'web', owner_id: SALES }),
    ]
    expect(created.map((r) => r.statusCode)).toEqual([201, 201])
    const pipeline = (
      await req('POST', '/v1/pipelines', 'admin', {
        name: 'Prodej',
        stages: [
          { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
          { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 20, is_won: true },
          { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 30, is_lost: true },
        ],
      })
    ).json()
    const deal = await req('POST', '/v1/deals', 'sales', {
      name: 'Dodávka pro Šťastnou',
      account_id: acc.id,
      pipeline_id: pipeline.id,
      stage_id: pipeline.stages[0].id,
      amount: { amount: '1000.00', currency: 'CZK' },
      owner_id: SALES,
    })
    expect(deal.statusCode).toBe(201)
  })
  afterAll(async () => {
    await t?.close()
  })

  it('najde bez ohledu na diakritiku a velikost písmen, začátek názvu má přednost před začátkem slova', async () => {
    const groups = await search('STASTN')
    expect(groups.map((g) => g.type)).toEqual(['account', 'contact', 'lead', 'deal'])
    expect(titles(groups, 'account')).toEqual(['Šťastná Strojírna', 'Nová Šťastná'])
    expect(titles(groups, 'lead')).toEqual(['Eva Malá'])
    expect(groups.find((g) => g.type === 'deal')!.items).toEqual([expect.objectContaining({ title: 'Dodávka pro Šťastnou', subtitle: 'Šťastná Strojírna', status: 'open' })])
    expect(titles(groups, 'contact')).toEqual([])
  })

  it('IČO, e-mail a telefon podle číslic, celé jméno', async () => {
    expect(titles(await search('27082440'), 'account')).toEqual(['Šťastná Strojírna'])
    expect(titles(await search('jan.novak@'), 'contact')).toEqual(['Jan Novák'])
    expect(titles(await search('602 123 456'), 'contact')).toEqual(['Jan Novák'])
    expect(titles(await search('jan nov'), 'contact')).toEqual(['Jan Novák'])
    expect(titles(await search('novak'), 'contact')).toEqual(['Jan Novák'])
  })

  it('rozsah dat: cizí záznam vidí jen uživatel s rozsahem všech', async () => {
    expect(titles(await search('cizinec'), 'account')).toEqual([])
    expect(titles(await search('cizinec', 'admin'), 'account')).toEqual(['Šťastný cizinec'])
  })

  it('skupina bez oprávnění chybí, typ a limit omezí výsledek', async () => {
    expect((await search('stastn', 'service')).map((g) => g.type)).toEqual(['account', 'contact', 'deal'])
    const one = await search('stastn', 'admin', '&type=account&limit=1')
    expect(one).toEqual([{ type: 'account', items: [expect.objectContaining({ title: 'Šťastná Strojírna' })], has_more: true }])
  })

  it('zvláštní znaky výrazu se hledají doslova a krátký výraz vrací 422', async () => {
    expect(titles(await search('%%'), 'account')).toEqual([])
    expect(titles(await search('.*'), 'account')).toEqual([])
    // unaccent mění … na ... a ⑴ na (1), metaznaky se proto escapují až po složení výrazu (revize před pilotem).
    await req('POST', '/v1/accounts', 'sales', { name: 'Axyz Znaky', owner_id: SALES })
    expect(titles(await search('A…'), 'account') ?? []).not.toContain('Axyz Znaky')
    expect(titles(await search('Znaky ⑴'), 'account') ?? []).toEqual([])
    expect((await req('GET', '/v1/search?q=%20a%20', 'sales')).statusCode).toBe(422)
    expect((await req('GET', '/v1/search', 'sales')).statusCode).toBe(422)
  })

  it('sloučená firma se nevrací', async () => {
    const merged = (await req('POST', '/v1/accounts', 'sales', { name: 'Zrušená Šťastná', owner_id: SALES })).json()
    expect(titles(await search('zrusena'), 'account')).toEqual(['Zrušená Šťastná'])
    const survivor = await t.db.selectFrom('core.accounts').select('id').where('name', '=', 'Nová Šťastná').executeTakeFirstOrThrow()
    await t.db.updateTable('core.accounts').set({ merged_into_id: survivor.id }).where('id', '=', merged.id).execute()
    expect(titles(await search('zrusena'), 'account')).toEqual([])
  })
})

// Obecný mechanismus bez databáze: skupina poskytovatele z vypnutého modulu chybí (ADR-137). Moduly hledání v registru
// (core, deals, leads) jsou nevypnutelné podle ADR-155, proto poskytovatele dodá vypnutelný testovací modul.
describe('hledání vynechá poskytovatele vypnutého modulu (ADR-137, ADR-155)', () => {
  const hit = (type: 'account' | 'deal') => ({ id: randomUUID(), type, title: `${type} hit`, subtitle: null, status: 'open' })
  const provider = (type: 'account' | 'deal') => ({ type, permission: `crm:${type}s:read`, find: async () => [hit(type)] })
  const ext = (id: string, type: 'account' | 'deal'): ModuleDefinition => ({ id, category: 'extension', dependsOn: [], migrations: null, personalData: false, erasurePhase: null, operations: {}, search: [provider(type)] })
  const run = async (disabled: string[]) => {
    const search = createSearchModule([ext('extaccounts', 'account'), ext('extdeals', 'deal')])
    const ctx = {
      query: { q: 'abc', limit: 5 },
      db: {},
      principal: { has: () => true },
      visibleOwners: async () => null,
      features: { moduleEnabled: async (id: string) => !disabled.includes(id), featureEnabled: async () => false },
    } as unknown as RequestContext
    const res = await search.operations.searchRecords!(ctx)
    return (res.body as { groups: { type: string }[] }).groups.map((g) => g.type)
  }

  it('vypnutý modul poskytovatele skupinu nevrátí, ostatní skupiny zůstanou', async () => {
    expect(await run([])).toEqual(['account', 'deal'])
    expect(await run(['extdeals'])).toEqual(['account'])
  })
})
