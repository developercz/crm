import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { contract, createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const OWNER = randomUUID()
const M1 = randomUUID()
const money = (amount: string, currency: string) => ({ amount, currency })

// Měny obchodu podle politiky allowed_currencies (ADR-181) a efektivní pásmo uživatele (ADR-180).
describe.skipIf(!DATABASE_URL)('měny obchodu podle politiky a pásmo uživatele (ADR-180, ADR-181)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  let pipeline: { id: string; stages: { id: string; name: string }[] }
  let accountId: string

  const req = (method: string, url: string, who: string, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })
  const stage = (name: string) => pipeline.stages.find((s) => s.name === name)!.id
  const setPolicies = async (values: Record<string, unknown>) => {
    const current = await req('GET', '/v1/settings/policies', 'admin')
    return req('PATCH', '/v1/settings/policies', 'admin', { values, reason: 'test měn' }, current.headers.etag as string)
  }
  const newDeal = (amount: { amount: string; currency: string }, extra: object = {}) =>
    req('POST', '/v1/deals', 'owner', { name: `D ${randomUUID()}`, account_id: accountId, pipeline_id: pipeline.id, stage_id: stage('Kvalifikace'), amount, owner_id: OWNER, ...extra })
  // Lístek ČNB s danými měnami, jak by ho uložil konektor fx.
  const storeList = async (date: string, currencies: string[]) => {
    await t.db.insertInto('fx.lists').values({ list_date: date, number: 1 } as never).execute()
    await t.db.insertInto('fx.rates').values(currencies.map((currency) => ({ list_date: date, currency, amount: 1, rate: '20.0000' })) as never).execute()
  }

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    auth.owner = `Bearer ${await t.token(OWNER, ['sales'])}`
    auth.m1 = `Bearer ${await t.token(M1, ['manager'])}`
    auth.admin = `Bearer ${await t.token(randomUUID(), ['admin'])}`
    for (const who of Object.keys(auth)) await req('GET', '/v1/users/me', who)
    const team = (await req('POST', '/v1/org/teams', 'admin', { name: `T ${randomUUID()}` })).json()
    await req('POST', '/v1/org/assignments', 'admin', { user_id: OWNER, manager_id: M1, team_id: team.id, valid_from: '2020-01-01', reason: 'nástup' })
    await req('POST', '/v1/org/assignments', 'admin', { user_id: M1, team_id: team.id, valid_from: '2020-01-01', reason: 'nástup' })
    pipeline = (
      await req('POST', '/v1/pipelines', 'admin', {
        name: `Měny ${randomUUID()}`,
        team_id: team.id,
        stages: [
          { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
          { name: 'Nabídka', probability: 0.5, forecast_category: 'best_case', order: 20 },
          { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 30, is_won: true },
          { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 40, is_lost: true },
        ],
      })
    ).json()
    accountId = (await req('POST', '/v1/accounts', 'owner', { name: 'Omega', owner_id: OWNER })).json().id
  })
  afterAll(async () => {
    await t?.close()
  })

  it('výchozí politika povoluje jen CZK a EUR a měnu mimo ni založení odmítne u pole částky', async () => {
    const policies = (await req('GET', '/v1/settings/policies', 'admin')).json()
    expect(policies.values.allowed_currencies).toEqual(['CZK', 'EUR'])
    expect(policies.defaults.allowed_currencies).toEqual(['CZK', 'EUR'])
    for (const currency of ['CZK', 'EUR']) expect((await newDeal(money('1000.00', currency))).statusCode).toBe(201)
    for (const currency of ['PLN', 'CHF']) {
      const res = await newDeal(money('1000.00', currency))
      expect(res.statusCode).toBe(422)
      expect(res.json().errors).toEqual([{ field: 'amount', message: expect.stringContaining(currency) }])
    }
    // Kód mimo formát ISO 4217 odmítne už kontrakt.
    expect((await newDeal(money('1000.00', 'chf'))).statusCode).toBe(422)
  })

  it('admin rozšíří politiku o měny lístku ČNB a obchody v nich pak založení přijme', async () => {
    const without = await setPolicies({ allowed_currencies: ['CZK', 'EUR', 'PLN', 'GBP', 'USD'] })
    expect(without.statusCode).toBe(422)
    expect(without.json().errors).toEqual([{ field: 'values.allowed_currencies', message: expect.stringContaining('PLN') }])
    await storeList('2026-12-21', ['EUR', 'PLN', 'GBP', 'USD'])
    const extended = await setPolicies({ allowed_currencies: ['CZK', 'EUR', 'PLN', 'GBP', 'USD'] })
    expect(extended.statusCode).toBe(200)
    expect(extended.json().values.allowed_currencies).toEqual(['CZK', 'EUR', 'PLN', 'GBP', 'USD'])
    expect(extended.json().defaults.allowed_currencies).toEqual(['CZK', 'EUR'])
    for (const currency of ['PLN', 'GBP', 'USD']) {
      const res = await newDeal(money('1000.00', currency))
      expect(res.statusCode).toBe(201)
      expect(contract.validateSchema('Deal', res.json())).toEqual([])
      expect(res.json().amount).toEqual(money('1000.00', currency))
    }
    expect((await newDeal(money('1000.00', 'CHF'))).statusCode).toBe(422)
  })

  it('přidat do politik jde jen CZK nebo měnu posledního lístku ČNB, odebrání projde vždy, stejně u group_currency', async () => {
    const before = await setPolicies({ allowed_currencies: ['CZK', 'EUR', 'PLN', 'GBP', 'USD', 'CHF'] })
    expect(before.statusCode).toBe(422)
    expect(before.json().errors).toEqual([{ field: 'values.allowed_currencies', message: expect.stringContaining('CHF') }])
    expect((await setPolicies({ group_currency: 'CHF' })).statusCode).toBe(422)
    // Pořadí a odebrání měn ani CZK lístek nepotřebují.
    expect((await setPolicies({ allowed_currencies: ['EUR', 'CZK'] })).statusCode).toBe(200)
    expect((await setPolicies({ group_currency: 'CZK' })).statusCode).toBe(200)
    await storeList('2026-12-22', ['EUR', 'PLN', 'GBP', 'USD', 'CHF'])
    const ok = await setPolicies({ allowed_currencies: ['CZK', 'EUR', 'PLN', 'GBP', 'USD', 'CHF'] })
    expect(ok.statusCode).toBe(200)
    expect(ok.json().values.allowed_currencies).toContain('CHF')
    // Vypnutý konektor kurzů lístek nedodá, nová měna mimo CZK neprojde. Měna, která už v politice je, změnu nezablokuje.
    const flags = (await req('GET', '/v1/settings/features', 'admin')).json().items as { key: string; version: number }[]
    const fx = flags.find((f) => f.key === 'module.fx')!
    expect((await req('PUT', '/v1/settings/features/module.fx', 'admin', { enabled: false, reason: 'test' }, `"${fx.version}"`)).statusCode).toBe(200)
    const off = await setPolicies({ group_currency: 'EUR' })
    expect(off.statusCode).toBe(422)
    expect(off.json().errors[0].field).toBe('values.group_currency')
    expect((await setPolicies({ allowed_currencies: ['CZK', 'EUR', 'PLN', 'GBP', 'USD', 'CHF'], deal_reopen_enabled: true })).statusCode).toBe(200)
    expect((await req('PUT', '/v1/settings/features/module.fx', 'admin', { enabled: true, reason: 'test' }, `"${fx.version + 1}"`)).statusCode).toBe(200)
    expect((await setPolicies({ group_currency: 'EUR' })).statusCode).toBe(200)
    expect((await setPolicies({ allowed_currencies: ['CZK', 'EUR', 'PLN', 'GBP', 'USD'], group_currency: 'CZK' })).statusCode).toBe(200)
  })

  it('odebraná měna nepůsobí zpětně: obchod se čte, mění v ostatních polích, posouvá a uzavírá, nová částka v ní ne', async () => {
    const created = (await newDeal(money('5000.00', 'PLN'))).json()
    expect((await setPolicies({ allowed_currencies: ['CZK', 'EUR', 'GBP', 'USD'] })).statusCode).toBe(200)
    try {
      expect((await req('GET', `/v1/deals/${created.id}`, 'owner')).json().amount).toEqual(money('5000.00', 'PLN'))
      // Formulář pošle částku beze změny spolu s názvem, uložená hodnota novou není.
      const renamed = await req('PATCH', `/v1/deals/${created.id}`, 'owner', { name: 'Přejmenovaný', amount: money('5000.00', 'PLN') }, '"1"')
      expect(renamed.statusCode).toBe(200)
      expect(renamed.json()).toMatchObject({ name: 'Přejmenovaný', version: 2 })
      const amount = await req('PATCH', `/v1/deals/${created.id}`, 'owner', { amount: money('6000.00', 'PLN') }, '"2"')
      expect(amount.statusCode).toBe(422)
      expect(amount.json().errors).toEqual([{ field: 'amount', message: expect.stringContaining('PLN') }])
      expect((await req('PATCH', `/v1/deals/${created.id}`, 'owner', { list_amount: money('7000.00', 'PLN') }, '"2"')).json().errors[0].field).toBe('list_amount')
      expect((await req('POST', `/v1/deals/${created.id}/stage`, 'owner', { stage_id: stage('Nabídka') }, '"2"')).statusCode).toBe(200)
      const won = await req('POST', `/v1/deals/${created.id}/stage`, 'owner', { stage_id: stage('Vyhráno'), closed_at: '2026-12-20' }, '"3"')
      expect(won.statusCode).toBe(200)
      expect(won.json()).toMatchObject({ status: 'won', actual_amount: money('5000.00', 'PLN') })
      // Oprava skutečné částky je nová hodnota v odebrané měně.
      const corrected = await req('PATCH', `/v1/deals/${created.id}`, 'admin', { actual_amount: money('4800.00', 'PLN'), reason: 'dobropis' }, '"4"')
      expect(corrected.statusCode).toBe(422)
      expect(corrected.json().errors[0].field).toBe('actual_amount')
      // Otevřený obchod v odebrané měně novou částku přijme se změnou měny na povolenou.
      const open = (await newDeal(money('100.00', 'CZK'))).json()
      await t.db.updateTable('deals.deals').set({ currency: 'PLN' }).where('id', '=', open.id).execute()
      const switched = await req('PATCH', `/v1/deals/${open.id}`, 'owner', { amount: money('25.00', 'EUR') }, '"1"')
      expect(switched.statusCode).toBe(200)
      expect(switched.json().amount).toEqual(money('25.00', 'EUR'))
    } finally {
      expect((await setPolicies({ allowed_currencies: ['CZK', 'EUR', 'PLN', 'GBP', 'USD'] })).statusCode).toBe(200)
    }
  })

  it('konverze leadu odmítne měnu mimo politiku u deal_amount dřív, než založí firmu', async () => {
    const lead = (await req('POST', '/v1/leads', 'owner', { first_name: 'Iva', last_name: 'Nová', email: 'iva@delta.cz', source: 'web', owner_id: OWNER, company_name: `Delta ${randomUUID()}` })).json().lead
    await req('POST', `/v1/leads/${lead.id}/status`, 'owner', { status: 'qualified' }, '"1"')
    const accounts = async () => Number((await t.db.selectFrom('core.accounts').select((eb) => eb.fn.countAll().as('n')).executeTakeFirstOrThrow()).n)
    const before = await accounts()
    const res = await req('POST', `/v1/leads/${lead.id}/convert`, 'owner', { deal_amount: money('1000.00', 'CHF') }, '"2"')
    expect(res.statusCode).toBe(422)
    expect(res.json().errors).toEqual([{ field: 'deal_amount', message: expect.stringContaining('CHF') }])
    expect(await accounts()).toBe(before)
    const ok = await req('POST', `/v1/leads/${lead.id}/convert`, 'owner', { deal_amount: money('1000.00', 'USD') }, '"2"')
    expect(ok.statusCode).toBe(200)
    expect((await req('GET', `/v1/deals/${ok.json().deal_id}`, 'owner')).json().amount).toEqual(money('1000.00', 'USD'))
  })

  it('pravidlo bez prahu v měně obchodu má podmínku částky splněnou pro každou kladnou slevu (ADR-77, ADR-81, ADR-181)', async () => {
    const thresholds = ['CZK', 'EUR', 'PLN', 'GBP', 'USD'].map((c) => money('1000.00', c))
    const rule = await req('POST', '/v1/settings/discount-rules', 'admin', { level: 1, active: true, combine: 'all', min_discount_amounts: thresholds, approver: { kind: 'manager_level', manager_level: 1 } })
    expect(rule.statusCode).toBe(201)
    const start = (dealId: string) => req('POST', '/v1/processes', 'owner', { type: 'discount_approval', parent_type: 'deal', parent_id: dealId })
    // Sleva pod prahem měny obchodu schválení nevyžaduje.
    const small = (await newDeal(money('900.00', 'USD'), { list_amount: money('1000.00', 'USD') })).json()
    expect((await start(small.id)).json().type).toContain('approval-not-required')
    // CHF přidaná do politiky po uložení pravidla práh nemá. Sleva 1 CHF schválení vyžaduje, obchod bez slevy ne.
    await storeList('2026-12-23', ['EUR', 'PLN', 'GBP', 'USD', 'CHF'])
    expect((await setPolicies({ allowed_currencies: ['CZK', 'EUR', 'PLN', 'GBP', 'USD', 'CHF'] })).statusCode).toBe(200)
    try {
      const chf = (await newDeal(money('999.00', 'CHF'), { list_amount: money('1000.00', 'CHF') })).json()
      const started = await start(chf.id)
      expect(started.statusCode).toBe(201)
      expect(started.json().approval).toMatchObject({ required_level: 1 })
      const none = (await newDeal(money('1000.00', 'CHF'), { list_amount: money('1000.00', 'CHF') })).json()
      expect((await start(none.id)).json().type).toContain('approval-not-required')
      // Další uložení pravidla musí pokrýt i CHF.
      const ruleId = rule.json().id as string
      const missing = await req('PUT', `/v1/settings/discount-rules/${ruleId}`, 'admin', { level: 1, active: true, combine: 'all', min_discount_amounts: thresholds, approver: { kind: 'manager_level', manager_level: 1 } }, `"${rule.json().version}"`)
      expect(missing.statusCode).toBe(422)
      expect(missing.json().errors).toEqual([{ field: 'min_discount_amounts', message: expect.stringContaining('CHF') }])
      const covered = await req('PUT', `/v1/settings/discount-rules/${ruleId}`, 'admin', { level: 1, active: false, combine: 'all', min_discount_amounts: [...thresholds, money('40.00', 'CHF')], approver: { kind: 'manager_level', manager_level: 1 } }, `"${rule.json().version}"`)
      expect(covered.statusCode).toBe(200)
    } finally {
      expect((await setPolicies({ allowed_currencies: ['CZK', 'EUR', 'PLN', 'GBP', 'USD'] })).statusCode).toBe(200)
    }
    // Práh v měně mimo politiku zůstává povolený, platí pro obchody v odebrané měně.
    const kept = (await req('GET', '/v1/settings/discount-rules', 'admin')).json().items.find((r: { id: string }) => r.id === rule.json().id)
    expect(kept.min_discount_amounts).toContainEqual(money('40.00', 'CHF'))
  })

  it('/v1/users/me vrací efektivní pásmo: vlastní volba, jinak pásmo výchozího subjektu (ADR-180)', async () => {
    const me = (await req('GET', '/v1/users/me', 'owner')).json()
    expect(me).toMatchObject({ time_zone: null, effective_time_zone: 'Europe/Prague' })
    expect(contract.validateSchema('User', me)).toEqual([])
    const prefs = await req('GET', '/v1/users/me/preferences', 'owner')
    const saved = await req('PUT', '/v1/users/me/preferences', 'owner', { locale: null, time_zone: 'America/New_York' }, prefs.headers.etag as string)
    expect(saved.statusCode).toBe(200)
    expect((await req('GET', '/v1/users/me', 'owner')).json()).toMatchObject({ time_zone: 'America/New_York', effective_time_zone: 'America/New_York' })
    // Pásmo subjektu má přednost před politikou company_timezone, ta se uplatní jen bez subjektu.
    expect((await setPolicies({ company_timezone: 'Europe/London' })).statusCode).toBe(200)
    expect((await req('GET', '/v1/users/me', 'm1')).json()).toMatchObject({ time_zone: null, effective_time_zone: 'Europe/Prague' })
    // Seznam uživatelů pásma nevrací.
    const users = (await req('GET', '/v1/users', 'admin')).json().items as Record<string, unknown>[]
    expect(users.every((u) => !('effective_time_zone' in u) && !('time_zone' in u))).toBe(true)
  })
})
