import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { LightMyRequestResponse } from 'fastify'
import { parse } from 'yaml'
import { CONTRACT_PATH, contract, createTestApp, type TestApp } from './helpers.js'
import { checkValidationRuleOps, readRecordFields } from '../src/platform/contract.js'
import { localizedText } from '../src/platform/validation-rules.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL

const ADMIN = randomUUID()
const ADMIN2 = randomUUID()
const SALES = randomUUID()
const MANAGER = randomUUID()
const BOTH = randomUUID()

type Res = LightMyRequestResponse

// Rozšíření x-validation-rules a katalog x-record-fields (ADR-200, ADR-201). Porušení zastaví start aplikace.
describe('kontrakt validačních pravidel a polí záznamu', () => {
  const doc = () => parse(readFileSync(CONTRACT_PATH, 'utf8'))

  it('uživatelské zápisy firem, kontaktů, leadů a obchodů mají x-validation-rules', () => {
    expect(checkValidationRuleOps(doc())).toEqual([])
    const ops = [...contract.operations.values()].filter((o) => o.validationRules).map((o) => `${o.operationId}:${o.validationRules!.entity}:${o.validationRules!.operation}`).sort()
    expect(ops).toEqual([
      'changeDealPipeline:deal:transition',
      'changeDealStage:deal:transition',
      'changeLeadStatus:lead:transition',
      'convertLead:lead:transition',
      'createAccount:account:create',
      'createContact:contact:create',
      'createDeal:deal:create',
      'createLead:lead:create',
      'replaceDealLineItems:deal:update',
      'setDealHold:deal:update',
      'updateAccount:account:update',
      'updateContact:contact:update',
      'updateDeal:deal:update',
      'updateLead:lead:update',
    ])
  })

  it('chybějící, neznámé nebo neodpovídající rozšíření je chyba', () => {
    const d = doc()
    delete d.paths['/v1/accounts'].post['x-validation-rules']
    d.paths['/v1/accounts/{id}'].patch['x-validation-rules'] = { entity: 'account', operation: 'transition', navic: 1 }
    d.paths['/v1/contacts/{id}'].patch['x-validation-rules'] = { entity: 'contact', operation: 'create' }
    d.paths['/v1/accounts/{id}'].get['x-validation-rulez'] = {}
    expect(checkValidationRuleOps(d)).toEqual(
      expect.arrayContaining([
        'createAccount: zápis custom bez x-validation-rules',
        'updateAccount: x-validation-rules má neznámou položku navic',
        'updateAccount: transition jen u leadu a obchodu',
        'updateContact: x-validation-rules neodpovídá x-custom-fields',
        'getAccount: neznámé rozšíření x-validation-rulez',
      ]),
    )
  })

  it('každé standardní pole katalogu je vlastnost odpovědi entity s odpovídajícím typem', () => {
    const d = doc()
    const fields = readRecordFields(d)
    const schemas: Record<string, string> = { account: 'Account', contact: 'Contact', lead: 'Lead', deal: 'Deal' }
    for (const [entity, list] of Object.entries(fields)) {
      const props = d.components.schemas[schemas[entity]!].properties as Record<string, { type?: string | string[]; $ref?: string; anyOf?: { $ref?: string }[] }>
      for (const f of list) {
        const p = props[f.key]
        expect(p, `${entity}.${f.key}`).toBeDefined()
        const types = [p!.type ?? []].flat()
        const isMoney = p!.$ref?.endsWith('/Money') || (p!.anyOf ?? []).some((a) => a.$ref?.endsWith('/Money'))
        if (f.type === 'money') expect(isMoney, `${entity}.${f.key}`).toBe(true)
        else if (f.type === 'number') expect(types.some((t) => t === 'number' || t === 'integer'), `${entity}.${f.key}`).toBe(true)
        else if (f.type === 'boolean') expect(types).toContain('boolean')
        else expect(types, `${entity}.${f.key}`).toContain('string')
      }
      // Povinná pole při založení jsou v required těla založení.
      const create = d.components.schemas[`${schemas[entity]}Create`].required as string[]
      expect(list.filter((f) => f.createRequired).map((f) => f.key).sort(), entity).toEqual([...create].sort())
    }
  })

  it('neplatná položka katalogu zastaví start', () => {
    const d = doc()
    d['x-record-fields'].entities.deal.fields.amount.type = 'penize'
    expect(() => readRecordFields(d)).toThrow(/neznámý typ/)
    const e = doc()
    e['x-record-fields'].entities.lead.fields.status.values = undefined
    expect(() => readRecordFields(e)).toThrow(/values/)
    // Pole typu ref nese druh odkazovaného záznamu pro výběr v editoru pravidel (ADR-209).
    const f = doc()
    delete f['x-record-fields'].entities.deal.fields.stage_id.ref
    expect(() => readRecordFields(f)).toThrow(/ref jen a vždy u typu ref/)
    const g = doc()
    g['x-record-fields'].entities.deal.fields.stage_id.ref = 'faze'
    expect(() => readRecordFields(g)).toThrow(/neznámý druh odkazu/)
    const h = doc()
    h['x-record-fields'].entities.deal.fields.name.ref = 'account'
    expect(() => readRecordFields(h)).toThrow(/ref jen a vždy u typu ref/)
    // Pole bez příznaku osobního údaje nebo s jinou hodnotou než logickou zastaví start (ADR-281).
    const i = doc()
    delete i['x-record-fields'].entities.contact.fields.email.personal
    expect(() => readRecordFields(i)).toThrow(/chybí příznak personal/)
    const j = doc()
    j['x-record-fields'].entities.lead.fields.status.personal = 'ne'
    expect(() => readRecordFields(j)).toThrow(/chybí příznak personal/)
  })

  // Architektonický test příznaku osobního údaje (ADR-281): každé standardní pole ho má a pole, které je i v katalogu
  // reportů, tam má stejnou hodnotu, aby reporty a integrace nerozhodovaly o témže poli různě.
  it('každé standardní pole má příznak personal a shoduje se s katalogem reportů', () => {
    const d = doc()
    const missing: string[] = []
    for (const [entity, e] of Object.entries<{ fields: Record<string, Record<string, unknown>> }>(d['x-record-fields'].entities)) {
      for (const [key, f] of Object.entries(e.fields)) if (typeof f.personal !== 'boolean') missing.push(`${entity}.${key}`)
    }
    expect(missing).toEqual([])
    const mismatch: string[] = []
    for (const [entity, list] of Object.entries(contract.recordFields)) {
      const report = d['x-report-catalog'].entities[entity]?.fields as Record<string, { personal: boolean }> | undefined
      for (const f of list) if (report?.[f.key] && report[f.key]!.personal !== f.personal) mismatch.push(`${entity}.${f.key}`)
    }
    expect(mismatch).toEqual([])
    // Kontaktní údaje osob jsou osobní údaj, technické odkazy a stavy ne.
    const flag = (entity: keyof typeof contract.recordFields, key: string) => contract.recordFields[entity].find((f) => f.key === key)!.personal
    for (const k of ['first_name', 'last_name', 'email', 'phone']) {
      expect(flag('contact', k)).toBe(true)
      expect(flag('lead', k)).toBe(true)
    }
    expect(flag('lead', 'disqualification_note')).toBe(true)
    expect(flag('deal', 'loss_note')).toBe(true)
    for (const k of ['owner_id', 'status', 'legal_entity_id', 'preferred_locale']) expect(flag('contact', k)).toBe(false)
  })

  it('text pravidla podle jazyka s přechodem na primární jazyk a základní hodnotu', () => {
    expect(localizedText('Vyplňte důvod', { 'en-GB': 'Fill in the reason' }, 'en-GB')).toBe('Fill in the reason')
    expect(localizedText('Vyplňte důvod', { 'en-GB': 'Fill in the reason' }, 'en-US')).toBe('Fill in the reason')
    expect(localizedText('Vyplňte důvod', { 'en-GB': 'Fill in the reason' }, 'de-DE')).toBe('Vyplňte důvod')
  })
})

describe.skipIf(!DATABASE_URL)('validační pravidla, rozložení a mapování konverze (integrace s Postgresem)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  let pipeline: { id: string; stages: { id: string; name: string }[] }
  const stage = (name: string) => pipeline.stages.find((s) => s.name === name)!.id

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    auth.admin = await t.signIn(ADMIN, ['admin'])
    auth.admin2 = await t.signIn(ADMIN2, ['admin'])
    auth.sales = await t.signIn(SALES, ['sales'])
    auth.manager = await t.signIn(MANAGER, ['manager'])
    auth.both = await t.signIn(BOTH, ['sales', 'manager'])
    await t.db.insertInto('i18n.locales').values({ id: randomUUID(), code: 'en-GB', name: 'English', enabled: true, fallback: 'cs-CZ' } as never).execute()
    pipeline = (
      await req('admin', 'POST', '/v1/pipelines', {
        name: 'Hlavní',
        stages: [
          { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
          { name: 'Nabídka', probability: 0.5, forecast_category: 'best_case', order: 20 },
          { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 30, is_won: true },
          { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 40, is_lost: true },
        ],
      })
    ).json()
    for (const f of [
      { entity: 'account', key: 'obor', type: 'picklist', label: 'Obor', options: [{ code: 'it', label: 'IT' }, { code: 'energetika', label: 'Energetika' }, { code: 'stary', label: 'Starý', active: false }] },
      { entity: 'deal', key: 'duvod_vyhry', type: 'text', label: 'Důvod výhry' },
      { entity: 'deal', key: 'duvod_slevy', type: 'text', label: 'Důvod slevy' },
      { entity: 'deal', key: 'zdroj', type: 'long_text', label: 'Zdroj' },
      { entity: 'deal', key: 'povinne', type: 'text', label: 'Povinné', required: true, default_value: 'x' },
      { entity: 'lead', key: 'obor', type: 'picklist', label: 'Obor', options: [{ code: 'it', label: 'IT' }, { code: 'stary', label: 'Starý' }] },
      { entity: 'lead', key: 'zdroj', type: 'text', label: 'Zdroj' },
      { entity: 'lead', key: 'pocet', type: 'number', label: 'Počet', scale: 2 },
      { entity: 'contact', key: 'pozice', type: 'text', label: 'Pozice' },
    ]) {
      const res = await req('admin', 'POST', '/v1/settings/custom-fields', f)
      expect(res.statusCode, res.body).toBe(201)
    }
  })

  afterAll(async () => {
    await t?.close()
  })

  function req(who: string, method: string, url: string, payload?: object, ifMatch?: string): Promise<Res> {
    return t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })
  }
  const rule = async (body: Record<string, unknown>) => {
    const res = await req('admin', 'POST', '/v1/settings/validation-rules', { name: `Pravidlo ${randomUUID().slice(0, 6)}`, message: 'Chyba pravidla', ...body })
    expect(res.statusCode, res.body).toBe(201)
    expect(contract.validateSchema('ValidationRule', res.json())).toEqual([])
    return res.json() as { id: string; version: number }
  }
  const deactivate = async (r: { id: string; version: number }) => {
    const res = await req('admin', 'PATCH', `/v1/settings/validation-rules/${r.id}`, { active: false }, `"${r.version}"`)
    expect(res.statusCode, res.body).toBe(200)
  }
  const errors = (res: Res) => (res.json().errors ?? []) as { field: string; message: string }[]
  const account = async (custom?: object) => {
    const res = await req('sales', 'POST', '/v1/accounts', { name: `Firma ${randomUUID().slice(0, 8)}`, owner_id: SALES, ...(custom ? { custom } : {}) })
    expect(res.statusCode, res.body).toBe(201)
    return res.json() as { id: string; version: number; name: string }
  }
  const deal = async (extra: object = {}) => {
    const a = await account()
    const res = await req('sales', 'POST', '/v1/deals', { name: 'Obchod', account_id: a.id, pipeline_id: pipeline.id, stage_id: stage('Kvalifikace'), amount: { amount: '100000.00', currency: 'CZK' }, owner_id: SALES, ...extra })
    expect(res.statusCode, res.body).toBe(201)
    return res.json() as { id: string; version: number; account_id: string }
  }
  const lead = async (extra: object = {}) => {
    const res = await req('sales', 'POST', '/v1/leads', { last_name: 'Nová', company_name: 'Alfa s.r.o.', source: 'web', owner_id: SALES, ...extra })
    expect(res.statusCode, res.body).toBe(201)
    return res.json().lead as { id: string; version: number }
  }

  describe('správa pravidel', () => {
    it('vyžaduje crm:settings:fields, odmítnutí se audituje', async () => {
      expect((await req('sales', 'GET', '/v1/settings/validation-rules')).statusCode).toBe(403)
      expect((await req('manager', 'POST', '/v1/settings/validation-rules', { entity: 'account', name: 'x', operations: ['create'], condition: { field: 'name', op: 'is_empty' }, error_field: 'name', message: 'x' })).statusCode).toBe(403)
      const denied = await t.db.selectFrom('platform.audit_events').select('action').where('actor_id', '=', SALES).where('outcome', '=', 'denied').execute()
      expect(denied.map((d) => d.action)).toContain('permission.denied')
    })

    it('založí pravidlo s překladem, audit nese jen názvy vlastností', async () => {
      const r = await rule({ entity: 'account', operations: ['create'], condition: { field: 'name', op: 'eq', value: 'zakázané' }, error_field: 'name', message: 'Název nejde', message_translations: { 'en-GB': 'Name not allowed' }, active: false })
      const audit = await t.db.selectFrom('platform.audit_events').selectAll().where('entity_id', '=', r.id).execute()
      expect(audit.map((a) => a.action)).toEqual(['settings.validation_rule_created'])
      expect(JSON.stringify(audit)).not.toContain('zakázané')
      expect((await req('admin', 'GET', `/v1/settings/validation-rules/${r.id}`)).headers.etag).toBe('"1"')
      const changed = await req('admin', 'PATCH', `/v1/settings/validation-rules/${r.id}`, { name: 'Jiný název' }, '"9"')
      expect(changed.statusCode).toBe(412)
    })

    it('statická kontrola: neznámé pole, operátor mimo typ, hodnota špatného typu, transition u firmy a chybný překlad', async () => {
      const res = await req('admin', 'POST', '/v1/settings/validation-rules', {
        entity: 'account',
        name: 'Špatné',
        operations: ['create', 'transition'],
        condition: { all: [{ field: 'custom.neni', op: 'is_empty' }, { field: 'name', op: 'gt', value: 'a' }, { field: 'custom.obor', op: 'eq', value: 'nic' }] },
        error_field: 'custom.taky_neni',
        message: 'x',
      })
      expect(res.statusCode).toBe(422)
      expect(errors(res).map((e) => e.field).sort()).toEqual(['condition.all.0.field', 'condition.all.1.op', 'condition.all.2.value', 'error_field', 'operations'])
      const tr = await req('admin', 'POST', '/v1/settings/validation-rules', { entity: 'account', name: 'x', operations: ['create'], condition: { field: 'name', op: 'is_empty' }, error_field: 'name', message: 'x', message_translations: { 'de-DE': 'x' } })
      expect(tr.statusCode).toBe(422)
      expect(errors(tr)[0]!.field).toMatch(/^message_translations/)
      const shape = await req('admin', 'POST', '/v1/settings/validation-rules', { entity: 'account', name: 'x', operations: ['create'], condition: { field: 'name', op: 'eq', value: 'a', script: 'x' }, error_field: 'name', message: 'x' })
      expect(shape.statusCode).toBe(422)
    })

    it('strop počtu uzlů a aktivních pravidel je politika, archivované pole nové pravidlo nepřijme', async () => {
      const policies = await req('admin', 'GET', '/v1/settings/policies')
      const set = await req('admin', 'PATCH', '/v1/settings/policies', { values: { validation_rule_max_nodes: 5, validation_rules_max_active_per_entity: 1 }, reason: 'test' }, policies.headers.etag as string)
      expect(set.statusCode, set.body).toBe(200)
      const big = await req('admin', 'POST', '/v1/settings/validation-rules', { entity: 'contact', name: 'Velké', operations: ['create'], condition: { any: Array.from({ length: 5 }, () => ({ field: 'email', op: 'is_empty' })) }, error_field: 'email', message: 'x' })
      expect(big.statusCode).toBe(422)
      expect(errors(big)[0]).toMatchObject({ field: 'condition' })
      const first = await rule({ entity: 'contact', operations: ['create'], condition: { field: 'email', op: 'eq', value: 'nikdo@example.cz' }, error_field: 'email' })
      const second = await req('admin', 'POST', '/v1/settings/validation-rules', { entity: 'contact', name: 'Druhé', operations: ['create'], condition: { field: 'email', op: 'is_empty' }, error_field: 'email', message: 'x' })
      expect(second.statusCode).toBe(422)
      expect(errors(second).map((e) => e.field)).toEqual(['active'])
      // Neaktivní pravidlo se do stropu nepočítá.
      await rule({ entity: 'contact', operations: ['create'], condition: { field: 'email', op: 'is_empty' }, error_field: 'email', active: false })
      await deactivate(first)
      const after = await req('admin', 'GET', '/v1/settings/policies')
      expect((await req('admin', 'PATCH', '/v1/settings/policies', { values: { validation_rule_max_nodes: 50, validation_rules_max_active_per_entity: 50 }, reason: 'zpět' }, after.headers.etag as string)).statusCode).toBe(200)
      const tmp = (await req('admin', 'POST', '/v1/settings/custom-fields', { entity: 'contact', key: 'stare', type: 'text', label: 'Staré' })).json()
      const used = await rule({ entity: 'contact', operations: ['update'], condition: { field: 'custom.stare', op: 'eq', value: 'nikdy' }, error_field: 'custom.stare', active: false })
      expect((await req('admin', 'PATCH', `/v1/settings/custom-fields/${tmp.id}`, { status: 'archived' }, `"${tmp.version}"`)).statusCode).toBe(200)
      const fresh = await req('admin', 'POST', '/v1/settings/validation-rules', { entity: 'contact', name: 'x', operations: ['update'], condition: { field: 'custom.stare', op: 'is_empty' }, error_field: 'email', message: 'x' })
      expect(fresh.statusCode).toBe(422)
      // Uložené pravidlo nad později archivovaným polem jde dál měnit bez změny podmínky (nepůsobí zpětně).
      expect((await req('admin', 'PATCH', `/v1/settings/validation-rules/${used.id}`, { name: 'Přejmenované' }, `"${used.version}"`)).statusCode).toBe(200)
    })
  })

  describe('uplatnění pravidel', () => {
    it('obchod ve fázi s příznakem won musí mít vyplněné vlastní pole, text v jazyce uživatele', async () => {
      const r = await rule({
        entity: 'deal',
        operations: ['transition'],
        condition: { all: [{ field: 'status', op: 'eq', value: 'won' }, { field: 'custom.duvod_vyhry', op: 'is_empty' }] },
        error_field: 'custom.duvod_vyhry',
        message: 'Vyplňte důvod výhry',
        message_translations: { 'en-GB': 'Fill in the win reason' },
      })
      const d = await deal()
      const won = { stage_id: stage('Vyhráno'), closed_at: '2026-12-20' }
      const res = await req('sales', 'POST', `/v1/deals/${d.id}/stage`, won, `"${d.version}"`)
      expect(res.statusCode, res.body).toBe(422)
      expect(res.json().type).toMatch(/problems\/validation$/)
      expect(errors(res)).toEqual([{ field: 'custom.duvod_vyhry', message: 'Vyplňte důvod výhry' }])
      // Zápis se celý vrátil: obchod zůstal ve fázi a verzi.
      const still = (await req('sales', 'GET', `/v1/deals/${d.id}`)).json()
      expect(still).toMatchObject({ stage_id: stage('Kvalifikace'), version: d.version })
      // Jiný jazyk uživatele dostane překlad pravidla.
      const prefs = await req('sales', 'GET', '/v1/users/me/preferences')
      await req('sales', 'PUT', '/v1/users/me/preferences', { locale: 'en-GB' }, prefs.headers.etag as string)
      const en = await req('sales', 'POST', `/v1/deals/${d.id}/stage`, won, `"${d.version}"`)
      expect(errors(en)).toEqual([{ field: 'custom.duvod_vyhry', message: 'Fill in the win reason' }])
      const prefs2 = await req('sales', 'GET', '/v1/users/me/preferences')
      await req('sales', 'PUT', '/v1/users/me/preferences', { locale: null }, prefs2.headers.etag as string)
      // Úprava není přechod, pravidlo jen s transition ji neblokuje. Po vyplnění pole výhra projde.
      const filled = await req('sales', 'PATCH', `/v1/deals/${d.id}`, { custom: { duvod_vyhry: 'Cena' } }, `"${d.version}"`)
      expect(filled.statusCode, filled.body).toBe(200)
      const ok = await req('sales', 'POST', `/v1/deals/${d.id}/stage`, won, filled.headers.etag as string)
      expect(ok.statusCode, ok.body).toBe(200)
      await deactivate(r)
    })

    it('sleva nad 10 % vyžaduje důvod při založení i úpravě, částka v jiné měně se nepřepočítává', async () => {
      const r = await rule({
        entity: 'deal',
        operations: ['create', 'update'],
        condition: { all: [{ field: 'discount_percent', op: 'gt', value: '10' }, { field: 'custom.duvod_slevy', op: 'is_empty' }] },
        error_field: 'custom.duvod_slevy',
        message: 'Sleva nad 10 % vyžaduje důvod',
      })
      const a = await account()
      const body = { name: 'Se slevou', account_id: a.id, pipeline_id: pipeline.id, stage_id: stage('Kvalifikace'), amount: { amount: '80000.00', currency: 'CZK' }, list_amount: { amount: '100000.00', currency: 'CZK' }, owner_id: SALES }
      const res = await req('sales', 'POST', '/v1/deals', body)
      expect(res.statusCode).toBe(422)
      expect(errors(res).map((e) => e.field)).toEqual(['custom.duvod_slevy'])
      const ok = await req('sales', 'POST', '/v1/deals', { ...body, custom: { duvod_slevy: 'Rámcová smlouva' } })
      expect(ok.statusCode, ok.body).toBe(201)
      const d = await deal({ list_amount: { amount: '100000.00', currency: 'CZK' } })
      const patch = await req('sales', 'PATCH', `/v1/deals/${d.id}`, { amount: { amount: '50000.00', currency: 'CZK' } }, `"${d.version}"`)
      expect(patch.statusCode).toBe(422)
      await deactivate(r)
      const big = await rule({ entity: 'deal', operations: ['create'], condition: { field: 'amount', op: 'gt', value: { amount: '1000000.00', currency: 'CZK' } }, error_field: 'amount', message: 'Nad milion jen se schválením' })
      expect((await req('sales', 'POST', '/v1/deals', { ...body, list_amount: undefined, amount: { amount: '2000000.00', currency: 'CZK' } })).statusCode).toBe(422)
      expect((await req('sales', 'POST', '/v1/deals', { ...body, list_amount: undefined, amount: { amount: '2000000.00', currency: 'EUR' } })).statusCode).toBe(201)
      await deactivate(big)
    })

    it('lead ve stavu qualified musí mít e-mail nebo telefon, pravidlo platí i na konverzi', async () => {
      const r = await rule({
        entity: 'lead',
        operations: ['transition'],
        condition: { all: [{ field: 'status', op: 'in', value: ['qualified', 'converted'] }, { field: 'email', op: 'is_empty' }, { field: 'phone', op: 'is_empty' }] },
        error_field: 'email',
        message: 'Kvalifikovaný lead potřebuje e-mail nebo telefon',
      })
      const l = await lead()
      const res = await req('sales', 'POST', `/v1/leads/${l.id}/status`, { status: 'qualified' }, `"${l.version}"`)
      expect(res.statusCode).toBe(422)
      expect(errors(res)).toEqual([{ field: 'email', message: 'Kvalifikovaný lead potřebuje e-mail nebo telefon' }])
      const withPhone = await req('sales', 'PATCH', `/v1/leads/${l.id}`, { phone: '+420777111222' }, `"${l.version}"`)
      expect(withPhone.statusCode, withPhone.body).toBe(200)
      const q = await req('sales', 'POST', `/v1/leads/${l.id}/status`, { status: 'qualified' }, withPhone.headers.etag as string)
      expect(q.statusCode, q.body).toBe(200)
      // Smazání telefonu je úprava, ne přechod, pravidlo ji nekontroluje. Konverze je přechod a odmítne se.
      const cleared = await req('sales', 'PATCH', `/v1/leads/${l.id}`, { phone: null }, q.headers.etag as string)
      expect(cleared.statusCode).toBe(200)
      const conv = await req('sales', 'POST', `/v1/leads/${l.id}/convert`, { create_deal: true, deal_amount: { amount: '1000.00', currency: 'CZK' }, pipeline_id: pipeline.id }, cleared.headers.etag as string)
      expect(conv.statusCode).toBe(422)
      expect(errors(conv).map((e) => e.field)).toEqual(['email'])
      // Konverze se celá vrátila, nevznikla firma ani lead nezměnil stav.
      expect((await req('sales', 'GET', `/v1/leads/${l.id}`)).json().status).toBe('qualified')
      await deactivate(r)
    })

    it('changed a previous: vlastník kvalifikovaného leadu se nemění a z Energetiky nejde odejít', async () => {
      const owner = await rule({
        entity: 'lead',
        operations: ['update'],
        condition: { all: [{ field: 'owner_id', op: 'changed' }, { field: 'status', op: 'eq', value: 'qualified' }] },
        error_field: 'owner_id',
        message: 'Vlastníka kvalifikovaného leadu mění jen převzetí',
      })
      const l = await lead({ email: 'a@example.cz' })
      const q = await req('sales', 'POST', `/v1/leads/${l.id}/status`, { status: 'qualified' }, `"${l.version}"`)
      const res = await req('sales', 'PATCH', `/v1/leads/${l.id}`, { owner_id: MANAGER }, q.headers.etag as string)
      expect(res.statusCode).toBe(422)
      expect((await req('sales', 'PATCH', `/v1/leads/${l.id}`, { company_name: 'Beta' }, q.headers.etag as string)).statusCode).toBe(200)
      await deactivate(owner)
      const sector = await rule({
        entity: 'account',
        operations: ['update'],
        condition: { all: [{ field: 'custom.obor', op: 'eq', value: 'energetika', previous: true }, { field: 'custom.obor', op: 'ne', value: 'energetika' }] },
        error_field: 'custom.obor',
        message: 'Obor energetiky nejde změnit',
      })
      const a = await account({ obor: 'energetika' })
      expect((await req('sales', 'PATCH', `/v1/accounts/${a.id}`, { custom: { obor: 'it' } }, `"${a.version}"`)).statusCode).toBe(422)
      expect((await req('sales', 'PATCH', `/v1/accounts/${a.id}`, { name: 'Jiný název' }, `"${a.version}"`)).statusCode).toBe(200)
      await deactivate(sector)
    })

    it('nepůsobí zpětně: uložené záznamy se nekontrolují, pravidlo platí od dalšího zápisu a jen pro uvedené operace', async () => {
      const old = await account()
      const r = await rule({ entity: 'account', operations: ['update'], condition: { field: 'custom.obor', op: 'is_empty' }, error_field: 'custom.obor', message: 'Vyplňte obor' })
      // Čtení a seznam starý záznam ukážou, nic se hromadně nekontroluje ani neoznačuje.
      expect((await req('sales', 'GET', `/v1/accounts/${old.id}`)).statusCode).toBe(200)
      expect((await req('sales', 'GET', '/v1/accounts?limit=100')).statusCode).toBe(200)
      // Pravidlo jen s update neblokuje založení.
      const fresh = await account()
      expect(fresh.id).toBeTruthy()
      // Další zápis starého záznamu pravidlo uplatní. Úprava beze změny nic nezapíše a pravidlo nevyhodnocuje.
      expect((await req('sales', 'PATCH', `/v1/accounts/${old.id}`, { name: old.name }, `"${old.version}"`)).statusCode).toBe(200)
      expect((await req('sales', 'PATCH', `/v1/accounts/${old.id}`, { name: 'Nový název' }, `"${old.version}"`)).statusCode).toBe(422)
      expect((await req('sales', 'PATCH', `/v1/accounts/${old.id}`, { name: 'Nový název', custom: { obor: 'it' } }, `"${old.version}"`)).statusCode).toBe(200)
      // Neaktivní pravidlo neplatí.
      await deactivate(r)
      expect((await req('sales', 'PATCH', `/v1/accounts/${fresh.id}`, { name: 'Bez oboru' }, `"${fresh.version}"`)).statusCode).toBe(200)
    })

    it('pozastavení obchodu je úprava a relativní den se počítá od dneška v pásmu firmy', async () => {
      const r = await rule({ entity: 'deal', operations: ['update'], condition: { all: [{ field: 'on_hold', op: 'eq', value: true }, { field: 'on_hold_until', op: 'gt', value: { today_offset_days: 30 } }] }, error_field: 'on_hold_until', message: 'Pozastavit jde nejvýš na 30 dní' })
      const d = await deal()
      const far = new Date(Date.now() + 60 * 86_400_000).toISOString().slice(0, 10)
      const near = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10)
      expect((await req('sales', 'POST', `/v1/deals/${d.id}/hold`, { on_hold: true, on_hold_until: far, reason: 'Čeká' }, `"${d.version}"`)).statusCode).toBe(422)
      expect((await req('sales', 'POST', `/v1/deals/${d.id}/hold`, { on_hold: true, on_hold_until: near, reason: 'Čeká' }, `"${d.version}"`)).statusCode).toBe(200)
      await deactivate(r)
    })

    it('výmaz osobních údajů se nikdy neblokuje', async () => {
      const r = await rule({ entity: 'contact', operations: ['create', 'update'], condition: { any: [{ field: 'email', op: 'is_empty' }, { field: 'last_name', op: 'ne', value: 'Svoboda' }] }, error_field: 'email', message: 'Kontakt musí mít e-mail' })
      const c = await req('sales', 'POST', '/v1/contacts', { last_name: 'Svoboda', email: 'jan@example.cz', owner_id: SALES, custom: { pozice: 'Ředitel' } })
      expect(c.statusCode, c.body).toBe(201)
      const request = await req('admin', 'POST', '/v1/privacy/erasure-requests', { subject_type: 'contact', subject_id: c.json().id, reason_code: 'subject_request' })
      expect(request.statusCode, request.body).toBe(201)
      const er = request.json()
      const approve = await req('admin2', 'POST', `/v1/privacy/erasure-requests/${er.id}/decision`, { decision: 'approve' }, `"${er.version}"`)
      expect(approve.statusCode, approve.body).toBe(200)
      await t.deliver()
      expect((await req('admin', 'GET', `/v1/privacy/erasure-requests/${er.id}`)).json().status).toBe('completed')
      const after = (await req('admin', 'GET', `/v1/contacts/${c.json().id}`)).json()
      expect(after).toMatchObject({ email: null, custom: {} })
      expect(after.anonymized_at).toBeTruthy()
      await deactivate(r)
    })

    it('vyhodnocení nepíše hodnoty záznamu do logu, auditu ani odpovědi', async () => {
      const r = await rule({ entity: 'contact', operations: ['create'], condition: { field: 'email', op: 'contains', value: 'zakazano' }, error_field: 'email', message: 'Doména není povolená' })
      const res = await req('sales', 'POST', '/v1/contacts', { last_name: 'Tajná', email: 'tajna@zakazano.cz', owner_id: SALES })
      expect(res.statusCode).toBe(422)
      expect(res.body).not.toContain('tajna@zakazano.cz')
      const audit = await t.db.selectFrom('platform.audit_events').selectAll().where('actor_id', '=', SALES).execute()
      expect(JSON.stringify(audit)).not.toContain('tajna@zakazano.cz')
      await deactivate(r)
    })

    it('okamžitá zpětná vazba: aktivní pravidla entity s oprávněním ke čtení entity, pole záznamu včetně vlastních', async () => {
      const r = await rule({ entity: 'deal', operations: ['create'], condition: { field: 'name', op: 'eq', value: 'Test' }, error_field: 'name', message: 'Jiný název' })
      const set = await req('sales', 'GET', '/v1/validation-rules/deal')
      expect(set.statusCode).toBe(200)
      expect(contract.validateSchema('ValidationRuleSet', set.json())).toEqual([])
      expect(set.json().rules.map((x: { id: string }) => x.id)).toContain(r.id)
      expect(set.json().today).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      const fields = (await req('sales', 'GET', '/v1/record-fields/deal')).json()
      expect(contract.validateSchema('RecordFieldList', fields)).toEqual([])
      expect(fields.fields.find((f: { key: string }) => f.key === 'custom.duvod_vyhry')).toMatchObject({ source: 'custom', type: 'string' })
      expect(fields.fields.find((f: { key: string }) => f.key === 'amount')).toMatchObject({ source: 'standard', type: 'money', form: 'edit', create_required: true, personal: false })
      expect(fields.fields.find((f: { key: string }) => f.key === 'loss_note')).toMatchObject({ source: 'standard', personal: true })
      expect(fields.fields.every((f: { personal?: unknown }) => typeof f.personal === 'boolean')).toBe(true)
      expect(fields.fields.filter((f: { type: string }) => f.type === 'ref').map((f: { key: string; ref: string }) => `${f.key}:${f.ref}`).sort()).toEqual(['account_id:account', 'legal_entity_id:legal_entity', 'pipeline_id:pipeline', 'primary_contact_id:contact', 'stage_id:stage'])
      const legal = await t.signIn(randomUUID(), ['legal'])
      expect((await t.app.inject({ method: 'GET', url: '/v1/validation-rules/lead', headers: { authorization: legal } })).statusCode).toBe(403)
      await deactivate(r)
    })
  })

  describe('mapování vlastních polí při konverzi', () => {
    let mappingVersion = 1

    it('typy musí sedět, cíl má jen jeden zdroj a zdroj musí být aktivní pole leadu', async () => {
      expect((await req('sales', 'GET', '/v1/settings/lead-conversion-mapping')).statusCode).toBe(403)
      const bad = await req('admin', 'PUT', '/v1/settings/lead-conversion-mapping', {
        items: [
          { lead_field: 'pocet', target_entity: 'deal', target_field: 'zdroj' },
          { lead_field: 'zdroj', target_entity: 'deal', target_field: 'duvod_slevy' },
          { lead_field: 'obor', target_entity: 'deal', target_field: 'duvod_slevy' },
          { lead_field: 'neni', target_entity: 'contact', target_field: 'pozice' },
        ],
      }, `"${mappingVersion}"`)
      expect(bad.statusCode).toBe(422)
      expect(errors(bad).map((e) => e.field).sort()).toEqual(['items.0.target_field', 'items.2.target_field', 'items.2.target_field', 'items.3.lead_field'])
    })

    it('konverze přenese mapované hodnoty, nepřijatou hodnotu vynechá a vrátí, pravidla cílových entit nevyhodnocuje', async () => {
      const put = await req('admin', 'PUT', '/v1/settings/lead-conversion-mapping', {
        items: [
          { lead_field: 'obor', target_entity: 'account', target_field: 'obor' },
          { lead_field: 'zdroj', target_entity: 'deal', target_field: 'zdroj' },
          { lead_field: 'zdroj', target_entity: 'contact', target_field: 'pozice' },
        ],
      }, `"${mappingVersion}"`)
      expect(put.statusCode, put.body).toBe(200)
      expect(contract.validateSchema('LeadConversionMapping', put.json())).toEqual([])
      mappingVersion = put.json().version
      const audit = await t.db.selectFrom('platform.audit_events').select('action').where('action', '=', 'settings.lead_conversion_mapping_updated').execute()
      expect(audit).toHaveLength(1)
      // Pravidlo založení obchodu by obchod z konverze odmítlo, konverze ho nevyhodnocuje.
      const r = await rule({ entity: 'deal', operations: ['create'], condition: { field: 'custom.duvod_vyhry', op: 'is_empty' }, error_field: 'custom.duvod_vyhry', message: 'x' })
      const l = await lead({ email: 'b@example.cz', custom: { obor: 'stary', zdroj: 'Veletrh' } })
      // Volba stary u firmy není aktivní, firma ji nepřijme a konverze ji vynechá.
      const q = await req('sales', 'POST', `/v1/leads/${l.id}/status`, { status: 'qualified' }, `"${l.version}"`)
      const conv = await req('sales', 'POST', `/v1/leads/${l.id}/convert`, { create_deal: true, deal_amount: { amount: '1000.00', currency: 'CZK' }, pipeline_id: pipeline.id }, q.headers.etag as string)
      expect(conv.statusCode, conv.body).toBe(200)
      const body = conv.json()
      expect(body.custom_fields_not_transferred).toEqual([{ entity: 'account', key: 'obor' }])
      const d = (await req('sales', 'GET', `/v1/deals/${body.deal_id}`)).json()
      // Mapovaná hodnota, výchozí hodnota povinného pole a povinnost se nevynucuje.
      expect(d.custom).toEqual({ zdroj: 'Veletrh', povinne: 'x' })
      expect((await req('sales', 'GET', `/v1/contacts/${body.contact_id}`)).json().custom).toEqual({ pozice: 'Veletrh' })
      expect((await req('sales', 'GET', `/v1/accounts/${body.account_id}`)).json().custom).toEqual({})
      expect((await req('sales', 'GET', `/v1/leads/${l.id}`)).json().custom).toMatchObject({ obor: 'stary', zdroj: 'Veletrh' })
      await deactivate(r)
    })

    it('existující firma se nemění a opakování vrátí stejný seznam nepřenesených polí', async () => {
      const a = await account({ obor: 'energetika' })
      const l = await lead({ email: 'c@example.cz', custom: { obor: 'it', zdroj: 'Web' } })
      const q = await req('sales', 'POST', `/v1/leads/${l.id}/status`, { status: 'qualified' }, `"${l.version}"`)
      const key = randomUUID()
      const send = () =>
        t.app.inject({
          method: 'POST',
          url: `/v1/leads/${l.id}/convert`,
          headers: { authorization: auth.sales!, 'idempotency-key': key, 'if-match': q.headers.etag as string },
          payload: { account_id: a.id, create_deal: false },
        })
      const first = await send()
      expect(first.statusCode, first.body).toBe(200)
      expect(first.json().custom_fields_not_transferred).toEqual([])
      expect((await req('sales', 'GET', `/v1/accounts/${a.id}`)).json().custom).toEqual({ obor: 'energetika' })
      const again = await send()
      expect(again.headers['idempotent-replayed']).toBe('true')
      expect(again.json().custom_fields_not_transferred).toEqual([])
      expect(again.json().contact_id).toBe(first.json().contact_id)
    })
  })

  describe('rozložení stránek', () => {
    const sections = (fields: string[], extra: object = {}) => [{ key: 'hlavni', label: 'Hlavní', label_translations: { 'en-GB': 'Main' }, columns: 2, fields: fields.map((f) => ({ field: f })), ...extra }]
    const DEAL_REQUIRED = ['name', 'account_id', 'pipeline_id', 'stage_id', 'amount', 'owner_id']

    it('statická kontrola: neznámé pole, opakování, povinná pole API, povinnost jen ve formuláři', async () => {
      expect((await req('sales', 'GET', '/v1/settings/page-layouts')).statusCode).toBe(403)
      const res = await req('admin', 'POST', '/v1/settings/page-layouts', {
        entity: 'deal',
        name: 'Špatné',
        sections: [{ key: 'a', label: 'A', columns: 1, fields: [{ field: 'name' }, { field: 'name' }, { field: 'custom.neni' }, { field: 'probability', required: true }] }],
      })
      expect(res.statusCode).toBe(422)
      expect(errors(res).map((e) => e.field).sort()).toEqual(['sections', 'sections.0.fields.1.field', 'sections.0.fields.2.field', 'sections.0.fields.3.required'])
    })

    it('rozložení podle role, výchozí a vestavěné, role nejde přiřadit dvěma rozložením', async () => {
      const builtin = (await req('sales', 'GET', '/v1/page-layouts/deal')).json()
      expect(builtin).toMatchObject({ source: 'builtin', layout_id: null })
      expect(builtin.sections[0].label).toBe('Podrobnosti')
      expect(builtin.sections[0].fields.map((f: { field: string }) => f.field)).toContain('expected_close_date')
      const def = await req('admin', 'POST', '/v1/settings/page-layouts', { entity: 'deal', name: 'Výchozí', is_default: true, sections: sections([...DEAL_REQUIRED, 'expected_close_date']) })
      expect(def.statusCode, def.body).toBe(201)
      expect(contract.validateSchema('PageLayout', def.json())).toEqual([])
      const sales = await req('admin', 'POST', '/v1/settings/page-layouts', { entity: 'deal', name: 'Obchodníci', roles: ['sales'], priority: 10, sections: sections([...DEAL_REQUIRED, 'custom.duvod_slevy'], { fields: [...DEAL_REQUIRED.map((f) => ({ field: f })), { field: 'custom.duvod_slevy', required: true }] }) })
      expect(sales.statusCode, sales.body).toBe(201)
      const manager = await req('admin', 'POST', '/v1/settings/page-layouts', { entity: 'deal', name: 'Manažeři', roles: ['manager'], priority: 5, sections: sections(DEAL_REQUIRED) })
      expect(manager.statusCode).toBe(201)
      const conflict = await req('admin', 'POST', '/v1/settings/page-layouts', { entity: 'deal', name: 'Kolize', roles: ['sales'], sections: sections(DEAL_REQUIRED) })
      expect(conflict.statusCode).toBe(409)
      expect((await req('sales', 'GET', '/v1/page-layouts/deal')).json()).toMatchObject({ source: 'role', layout_id: sales.json().id })
      expect((await req('manager', 'GET', '/v1/page-layouts/deal')).json()).toMatchObject({ source: 'role', layout_id: manager.json().id })
      // Uživatel s více rolemi dostane rozložení s nejvyšší prioritou.
      expect((await req('both', 'GET', '/v1/page-layouts/deal')).json()).toMatchObject({ layout_id: sales.json().id })
      expect((await req('admin', 'GET', '/v1/page-layouts/deal')).json()).toMatchObject({ source: 'default', layout_id: def.json().id })
      // Nové výchozí převezme výchozí v téže transakci, starý přijde o příznak.
      const second = await req('admin', 'POST', '/v1/settings/page-layouts', { entity: 'deal', name: 'Nové výchozí', is_default: true, sections: sections(DEAL_REQUIRED) })
      expect(second.statusCode).toBe(201)
      expect((await req('admin', 'GET', `/v1/settings/page-layouts/${def.json().id}`)).json().is_default).toBe(false)
      // Archivace odebere roli, obchodník pak dostane výchozí rozložení.
      const s = sales.json()
      const archived = await req('admin', 'PATCH', `/v1/settings/page-layouts/${s.id}`, { status: 'archived' }, `"${s.version}"`)
      expect(archived.statusCode, archived.body).toBe(200)
      expect(archived.json()).toMatchObject({ status: 'archived', roles: [], is_default: false })
      expect((await req('sales', 'GET', '/v1/page-layouts/deal')).json()).toMatchObject({ source: 'default', layout_id: second.json().id })
      const audit = await t.db.selectFrom('platform.audit_events').select(['action', 'entity_id']).where('entity_type', '=', 'page_layout').orderBy('id').execute()
      expect(audit.filter((a) => a.entity_id === def.json().id).map((a) => a.action)).toEqual(['settings.page_layout_created', 'settings.page_layout_updated'])
    })

    it('rozložení je jen ovládání: pole mimo rozložení API dál vrací a přijímá podle oprávnění', async () => {
      const layout = (await req('sales', 'GET', '/v1/page-layouts/deal')).json()
      const placed = layout.sections.flatMap((x: { fields: { field: string }[] }) => x.fields.map((f) => f.field))
      expect(placed).not.toContain('expected_close_date')
      const d = await deal({ expected_close_date: '2027-01-31' })
      expect((await req('sales', 'GET', `/v1/deals/${d.id}`)).json().expected_close_date).toBe('2027-01-31')
      const patch = await req('sales', 'PATCH', `/v1/deals/${d.id}`, { expected_close_date: '2027-02-28', custom: { duvod_vyhry: 'mimo rozložení' } }, `"${d.version}"`)
      expect(patch.statusCode).toBe(200)
      expect(patch.json()).toMatchObject({ expected_close_date: '2027-02-28', custom: { duvod_vyhry: 'mimo rozložení' } })
    })

    it('archivované vlastní pole na rozložení zůstane, nově umístit nejde', async () => {
      const f = (await req('admin', 'POST', '/v1/settings/custom-fields', { entity: 'contact', key: 'docasne', type: 'text', label: 'Dočasné' })).json()
      const layout = (await req('admin', 'POST', '/v1/settings/page-layouts', { entity: 'contact', name: 'Kontakty', sections: sections(['last_name', 'owner_id', 'custom.docasne']) })).json()
      await req('admin', 'PATCH', `/v1/settings/custom-fields/${f.id}`, { status: 'archived' }, `"${f.version}"`)
      const keep = await req('admin', 'PATCH', `/v1/settings/page-layouts/${layout.id}`, { sections: sections(['custom.docasne', 'last_name', 'owner_id']) }, `"${layout.version}"`)
      expect(keep.statusCode, keep.body).toBe(200)
      const other = await req('admin', 'POST', '/v1/settings/page-layouts', { entity: 'contact', name: 'Jiné', sections: sections(['last_name', 'owner_id', 'custom.docasne']) })
      expect(other.statusCode).toBe(422)
    })
  })
})
