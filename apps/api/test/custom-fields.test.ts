import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { LightMyRequestResponse } from 'fastify'
import { CONTRACT_PATH, contract, createTestApp, type TestApp } from './helpers.js'
import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { checkCustomFieldRules } from '../src/platform/contract.js'
import { customValuesSchema, type CustomFieldDef } from '../src/platform/custom-fields.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL

const ADMIN = randomUUID()
const ADMIN2 = randomUUID()
const SALES = randomUUID()
const SALES2 = randomUUID()
const BI = randomUUID()

type Res = LightMyRequestResponse

// Dynamická část kontraktu (ADR-196): operace s custom v těle bez x-custom-fields nebo s neznámou položkou zastaví start.
describe('pravidla x-custom-fields v kontraktu', () => {
  const doc = () => parse(readFileSync(CONTRACT_PATH, 'utf8'))
  it('platný kontrakt pravidla splňuje a zápis custom mají právě operace entit', () => {
    expect(checkCustomFieldRules(doc())).toEqual([])
    const ops = [...contract.operations.values()].filter((o) => o.customFields).map((o) => `${o.operationId}:${o.customFields!.entity}:${o.customFields!.mode}`).sort()
    expect(ops).toEqual(['createAccount:account:create', 'createContact:contact:create', 'createDeal:deal:create', 'createLead:lead:create', 'updateAccount:account:update', 'updateContact:contact:update', 'updateDeal:deal:update', 'updateLead:lead:update'])
  })
  it('chybějící, neznámé nebo zbytečné rozšíření je chyba', () => {
    const d = doc()
    delete d.paths['/v1/accounts'].post['x-custom-fields']
    d.paths['/v1/accounts/{id}'].patch['x-custom-fields'] = { entity: 'firma', mode: 'update', navic: 1 }
    d.paths['/v1/accounts/{id}'].get['x-custom-fields'] = { entity: 'account', mode: 'update' }
    d.paths['/v1/accounts/{id}'].get['x-custom-fieldz'] = {}
    const errors = checkCustomFieldRules(d)
    expect(errors).toEqual(expect.arrayContaining([
      'createAccount: tělo má custom bez x-custom-fields',
      'updateAccount: x-custom-fields má neznámou položku navic',
      'updateAccount: x-custom-fields má neznámou entitu firma',
      'getAccount: x-custom-fields bez custom v těle',
      'getAccount: neznámé rozšíření x-custom-fieldz',
    ]))
  })
})

// Vlastní pole (ADR-196 až ADR-198): správa metadat, dynamické schéma, ověření hodnot, rozsah dat odkazů, výmaz a události.
describe.skipIf(!DATABASE_URL)('vlastní pole (integrace s Postgresem)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  const logs: string[] = []
  let pipeline: { id: string; stages: { id: string }[] }

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!, { logStream: { write: (line) => void logs.push(line) } })
    auth.admin = await t.signIn(ADMIN, ['admin'])
    auth.admin2 = await t.signIn(ADMIN2, ['admin'])
    auth.sales = await t.signIn(SALES, ['sales'])
    auth.sales2 = await t.signIn(SALES2, ['sales'])
    auth.bi = await t.signIn(BI, ['bi'])
    // Druhý jazyk pro překlady popisků (ADR-96).
    await t.db.insertInto('i18n.locales').values({ id: randomUUID(), code: 'en-GB', name: 'English', enabled: true, fallback: 'cs-CZ' } as never).execute()
    pipeline = (
      await req('admin', 'POST', '/v1/pipelines', {
        name: 'Hlavní',
        stages: [
          { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
          { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 20, is_won: true },
          { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 30, is_lost: true },
        ],
      })
    ).json()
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
  const field = async (body: Record<string, unknown>) => {
    const res = await req('admin', 'POST', '/v1/settings/custom-fields', body)
    expect(res.statusCode, res.body).toBe(201)
    expect(contract.validateSchema('CustomField', res.json())).toEqual([])
    return res.json() as { id: string; key: string; version: number }
  }
  const patchField = (id: string, version: number, body: object) => req('admin', 'PATCH', `/v1/settings/custom-fields/${id}`, body, `"${version}"`)
  const account = (custom?: object, who = 'sales', owner = SALES) => req(who, 'POST', '/v1/accounts', { name: `Firma ${randomUUID().slice(0, 8)}`, owner_id: owner, ...(custom ? { custom } : {}) })
  const errorsOf = (res: Res) => (res.json().errors ?? []).map((e: { field: string; message_key?: string; key?: string }) => e.field)

  describe('správa metadat', () => {
    it('vyžaduje crm:settings:fields, obchodník ani bi pole nespravují', async () => {
      expect((await req('sales', 'GET', '/v1/settings/custom-fields')).statusCode).toBe(403)
      expect((await req('bi', 'POST', '/v1/settings/custom-fields', { entity: 'account', key: 'x', type: 'text', label: 'X' })).statusCode).toBe(403)
      expect(contract.permissions.get('crm:settings:fields')).toEqual({ roles: ['admin'], sensitive: false })
      const denied = await t.db.selectFrom('platform.audit_events').select('action').where('actor_id', '=', SALES).where('outcome', '=', 'denied').execute()
      expect(denied.map((d) => d.action)).toContain('permission.denied')
    })

    it('založí číselník s překlady, zapíše audit a událost bez popisků a voleb', async () => {
      const f = await field({
        entity: 'account',
        key: 'obor',
        type: 'picklist',
        label: 'Obor',
        label_translations: { 'en-GB': 'Industry' },
        options: [
          { code: 'energetika', label: 'Energetika', label_translations: { 'en-GB': 'Energy' } },
          { code: 'strojirenstvi', label: 'Strojírenství' },
          { code: 'it', label: 'IT' },
        ],
        default_value: 'it',
        position: 10,
      })
      const ev = await t.db.selectFrom('platform.outbox').selectAll().where('aggregate_id', '=', f.id).executeTakeFirstOrThrow()
      expect(ev.type).toBe('settings.custom_field_changed')
      expect(ev.data).toMatchObject({ entity: 'account', key: 'obor', type: 'picklist', change: 'created', status: 'active' })
      expect(JSON.stringify(ev.data)).not.toContain('Energetika')
      const audit = await t.db.selectFrom('platform.audit_events').select(['action', 'changed_fields']).where('entity_id', '=', f.id).execute()
      expect(audit.map((a) => a.action)).toEqual(['settings.custom_field_created'])
      // Neregistrovaný jazyk překladu vrací 422.
      const bad = await req('admin', 'POST', '/v1/settings/custom-fields', { entity: 'account', key: 'spatny', type: 'text', label: 'X', label_translations: { 'xx-XX': 'X' } })
      expect(bad.statusCode).toBe(422)
    })

    it('klíč je jedinečný navždy, ani po archivaci ho nejde použít znovu', async () => {
      const f = await field({ entity: 'contact', key: 'docasne', type: 'text', label: 'Dočasné' })
      expect((await patchField(f.id, 1, { status: 'archived' })).statusCode).toBe(200)
      const again = await req('admin', 'POST', '/v1/settings/custom-fields', { entity: 'contact', key: 'docasne', type: 'text', label: 'Znovu' })
      expect(again.statusCode).toBe(409)
      // Stejný klíč u jiné entity je jiné pole.
      await field({ entity: 'lead', key: 'docasne', type: 'text', label: 'Dočasné' })
    })

    it('typ jde změnit jen z textu na dlouhý text, místa jen zvýšit, osobní údaj jen zapnout, volbu jen deaktivovat', async () => {
      const text = await field({ entity: 'deal', key: 'poznamka_obchodu', type: 'text', label: 'Poznámka', max_length: 100 })
      const toNumber = await patchField(text.id, 1, { type: 'number' })
      expect(toNumber.statusCode).toBe(422)
      expect(errorsOf(toNumber)).toEqual(['type'])
      const toLong = await patchField(text.id, 1, { type: 'long_text' })
      expect(toLong.statusCode).toBe(200)
      expect(toLong.json()).toMatchObject({ type: 'long_text', version: 2 })

      const num = await field({ entity: 'deal', key: 'pocet_licenci', type: 'number', label: 'Licence', scale: 2 })
      expect((await patchField(num.id, 1, { scale: 1 })).statusCode).toBe(422)
      expect((await patchField(num.id, 1, { scale: 3 })).statusCode).toBe(200)

      const p = await field({ entity: 'deal', key: 'citlive', type: 'text', label: 'Citlivé', personal: true })
      const off = await patchField(p.id, 1, { personal: false })
      expect(off.statusCode).toBe(422)
      expect(errorsOf(off)).toEqual(['personal'])

      const pick = await field({ entity: 'deal', key: 'kanal', type: 'picklist', label: 'Kanál', options: [{ code: 'web', label: 'Web' }, { code: 'telefon', label: 'Telefon' }] })
      const removed = await patchField(pick.id, 1, { options: [{ code: 'web', label: 'Web' }] })
      expect(removed.statusCode).toBe(422)
      const deactivated = await patchField(pick.id, 1, { options: [{ code: 'web', label: 'Web' }, { code: 'telefon', label: 'Telefonicky', active: false }] })
      expect(deactivated.statusCode).toBe(200)
      // Odkaz na uživatele ani záznam nemá výchozí hodnotu, číselník bez voleb nejde.
      expect((await req('admin', 'POST', '/v1/settings/custom-fields', { entity: 'deal', key: 'bez_voleb', type: 'picklist', label: 'X', options: [] })).statusCode).toBe(422)
      expect((await req('admin', 'POST', '/v1/settings/custom-fields', { entity: 'deal', key: 'ref_def', type: 'record', ref_entity: 'account', label: 'X', default_value: randomUUID() })).statusCode).toBe(422)
      expect((await req('admin', 'POST', '/v1/settings/custom-fields', { entity: 'deal', key: 'ref_bez', type: 'record', label: 'X' })).statusCode).toBe(422)
    })

    it('změna vyžaduje If-Match a odmítne starou verzi', async () => {
      const f = await field({ entity: 'lead', key: 'zdroj_kampane', type: 'text', label: 'Kampaň' })
      const without = await t.app.inject({ method: 'PATCH', url: `/v1/settings/custom-fields/${f.id}`, headers: { authorization: auth.admin! }, payload: { label: 'Nová' } })
      expect(without.statusCode).toBe(422)
      expect(errorsOf(without)).toEqual(['If-Match'])
      expect((await patchField(f.id, 1, { label: 'Kampaň A' })).statusCode).toBe(200)
      expect((await patchField(f.id, 1, { label: 'Kampaň B' })).statusCode).toBe(412)
    })

    it('strop aktivních polí entity je politika, archivované pole se nepočítá a obnovení se do stropu počítá', async () => {
      const t2 = await createTestApp(DATABASE_URL!, { policies: { custom_fields_max_per_entity: 2 } })
      try {
        const a = `Bearer ${await t2.token(ADMIN, ['admin'])}`
        const post = (key: string) => t2.app.inject({ method: 'POST', url: '/v1/settings/custom-fields', headers: { authorization: a, 'idempotency-key': randomUUID() }, payload: { entity: 'account', key, type: 'boolean', label: key } })
        const first = (await post('a1')).json()
        expect((await post('a2')).statusCode).toBe(201)
        const third = await post('a3')
        expect(third.statusCode).toBe(422)
        expect(errorsOf(third)).toEqual(['entity'])
        const arch = await t2.app.inject({ method: 'PATCH', url: `/v1/settings/custom-fields/${first.id}`, headers: { authorization: a, 'if-match': '"1"' }, payload: { status: 'archived' } })
        expect(arch.statusCode).toBe(200)
        expect((await post('a3')).statusCode).toBe(201)
        const restore = await t2.app.inject({ method: 'PATCH', url: `/v1/settings/custom-fields/${first.id}`, headers: { authorization: a, 'if-match': '"2"' }, payload: { status: 'active' } })
        expect(restore.statusCode).toBe(422)
      } finally {
        await t2.close()
      }
    })
  })

  describe('schéma entity', () => {
    it('vrací pole a JSON Schema pro zápis, jen s oprávněním ke čtení entity', async () => {
      const res = await req('sales', 'GET', '/v1/custom-fields/schemas/account')
      expect(res.statusCode).toBe(200)
      expect(contract.validateSchema('CustomFieldSchema', res.json())).toEqual([])
      const body = res.json()
      expect(body.fields.map((f: { key: string }) => f.key)).toContain('obor')
      expect(body.values_schema.properties.obor.anyOf[0]).toEqual({ type: 'string', enum: ['energetika', 'strojirenstvi', 'it'] })
      expect(body.values_schema.additionalProperties).toBe(false)
      // Role legal nečte leady, schéma leadů jí nepatří.
      const legal = await t.signIn(randomUUID(), ['legal'])
      const denied = await t.app.inject({ method: 'GET', url: '/v1/custom-fields/schemas/lead', headers: { authorization: legal } })
      expect(denied.statusCode).toBe(403)
    })

    it('zveřejněné schéma je totéž, kterým API ověřuje nové hodnoty', async () => {
      const defs: CustomFieldDef[] = [
        { id: randomUUID(), entity: 'deal', key: 'n', type: 'number', label: 'N', labelTranslations: {}, helpText: null, helpTextTranslations: {}, required: false, defaultValue: null, personal: false, status: 'active', position: 0, options: [], maxLength: null, scale: 2, refEntity: null, ownerClientId: null, version: 1, createdAt: new Date(), changedBy: null, changedAt: null },
      ]
      const schema = customValuesSchema(defs, { maxPerEntity: 1, maxOptions: 1, textMax: 10, longTextMax: 10, valuesMaxBytes: 1024 })
      expect(schema.properties).toEqual({ n: { anyOf: [{ type: 'string', pattern: '^-?\\d{1,18}(\\.\\d{1,2})?$' }, { type: 'null' }] } })
    })
  })

  describe('hodnoty podle typu', () => {
    const keys: Record<string, string> = {}
    beforeAll(async () => {
      const make = async (key: string, body: object) => {
        keys[key] = (await field({ entity: 'contact', key, label: key, ...body })).id
      }
      await make('t_text', { type: 'text', max_length: 5 })
      await make('t_long', { type: 'long_text' })
      await make('t_num', { type: 'number', scale: 2 })
      await make('t_money', { type: 'money' })
      await make('t_date', { type: 'date' })
      await make('t_dt', { type: 'datetime' })
      await make('t_bool', { type: 'boolean' })
      await make('t_pick', { type: 'picklist', options: [{ code: 'a', label: 'A' }, { code: 'b', label: 'B' }, { code: 'c', label: 'C', active: false }] })
      await make('t_multi', { type: 'multi_picklist', options: [{ code: 'x', label: 'X' }, { code: 'y', label: 'Y' }] })
      await make('t_user', { type: 'user' })
      await make('t_acc', { type: 'record', ref_entity: 'account' })
    })
    const contact = (custom: object) => req('sales', 'POST', '/v1/contacts', { last_name: 'Nová', owner_id: SALES, custom })

    it('přijme platné hodnoty všech typů a uloží je v jednotném tvaru', async () => {
      const acc = (await account()).json()
      const res = await contact({
        t_text: 'abc',
        t_long: 'dlouhý text',
        t_num: '0012.5',
        t_money: { amount: '10.50', currency: 'EUR' },
        t_date: '2026-12-31',
        t_dt: '2026-12-26T10:00:00+01:00',
        t_bool: false,
        t_pick: 'a',
        t_multi: ['y', 'x'],
        t_user: SALES2,
        t_acc: acc.id,
      })
      expect(res.statusCode, res.body).toBe(201)
      const c = res.json()
      expect(contract.validateSchema('Contact', c)).toEqual([])
      expect(c.custom).toMatchObject({ t_num: '12.5', t_dt: '2026-12-26T09:00:00.000Z', t_bool: false, t_multi: ['y', 'x'], t_money: { amount: '10.50', currency: 'EUR' } })
    })

    it('hodnota mimo typ vrací 422 s cestou custom.<klíč> pro každé pole', async () => {
      const res = await contact({
        t_text: 'příliš dlouhé',
        t_num: '1.234',
        t_date: '31. 12. 2026',
        t_dt: 'zítra',
        t_bool: 'ano',
        t_pick: 'z',
        t_multi: ['z'],
        t_user: 'neni-uuid',
        t_acc: 'neni-uuid',
      })
      expect(res.statusCode).toBe(422)
      const fields = errorsOf(res)
      for (const k of ['t_text', 't_num', 't_date', 't_dt', 't_bool', 't_pick', 't_multi', 't_user', 't_acc']) expect(fields.some((f: string) => f === `custom.${k}` || f.startsWith(`custom.${k}.`)), k).toBe(true)
      // Částku, která neodpovídá ani obecnému tvaru hodnoty, odmítne už validace kontraktu se stejnou cestou.
      const money = await contact({ t_money: { amount: '10', currency: 'EUR' } })
      expect(money.statusCode).toBe(422)
      expect(errorsOf(money).every((f: string) => f.startsWith('custom.t_money'))).toBe(true)
    })

    it('neznámé pole vrací 422 u custom.<klíč>', async () => {
      const res = await contact({ neexistuje: 'x' })
      expect(res.statusCode).toBe(422)
      expect(errorsOf(res)).toEqual(['custom.neexistuje'])
    })

    it('neaktivní volba, nepovolená měna a neaktivní uživatel jako nová hodnota neprojdou', async () => {
      const res = await contact({ t_pick: 'c', t_money: { amount: '1.00', currency: 'USD' }, t_user: randomUUID() })
      expect(res.statusCode).toBe(422)
      expect(errorsOf(res).sort()).toEqual(['custom.t_money.currency', 'custom.t_pick', 'custom.t_user'])
    })

    it('úprava mění jen uvedená pole, null hodnotu vymaže a shodná hodnota se znovu neověřuje', async () => {
      const created = (await contact({ t_text: 'abc', t_pick: 'a' })).json()
      // Volba a se mezitím deaktivuje, uložená hodnota ale zůstává a formulář ji smí poslat zpět.
      const meta = (await req('admin', 'GET', `/v1/settings/custom-fields/${keys.t_pick}`)).json()
      const off = await patchField(keys.t_pick!, meta.version, { options: [{ code: 'a', label: 'A', active: false }, { code: 'b', label: 'B' }, { code: 'c', label: 'C', active: false }] })
      expect(off.statusCode).toBe(200)
      const same = await req('sales', 'PATCH', `/v1/contacts/${created.id}`, { custom: { t_pick: 'a', t_bool: true } }, `"${created.version}"`)
      expect(same.statusCode, same.body).toBe(200)
      expect(same.json().custom).toMatchObject({ t_text: 'abc', t_pick: 'a', t_bool: true })
      const cleared = await req('sales', 'PATCH', `/v1/contacts/${created.id}`, { custom: { t_text: null } }, `"${same.json().version}"`)
      expect(cleared.statusCode).toBe(200)
      expect(cleared.json().custom).not.toHaveProperty('t_text')
      const back = await patchField(keys.t_pick!, off.json().version, { options: [{ code: 'a', label: 'A' }, { code: 'b', label: 'B' }, { code: 'c', label: 'C', active: false }] })
      expect(back.statusCode).toBe(200)
      // Audit nese klíče změněných polí, ne hodnoty. Událost jen custom.
      const audit = await t.db.selectFrom('platform.audit_events').select('changed_fields').where('entity_id', '=', created.id).where('action', '=', 'contact.updated').execute()
      expect(audit.map((a) => a.changed_fields).sort()).toEqual([['custom.t_bool'], ['custom.t_text']])
      const events = await t.db.selectFrom('platform.outbox').select('data').where('aggregate_id', '=', created.id).where('type', '=', 'contact.updated').execute()
      expect(events.map((e) => (e.data as { changed_fields: string[] }).changed_fields)).toEqual([['custom'], ['custom']])
    })

    it('velikost všech hodnot omezuje politika, zápis, který ji nezvětší, projde', async () => {
      const t2 = await createTestApp(DATABASE_URL!, { policies: { custom_values_max_bytes: 1024 } })
      try {
        const a = await t2.signIn(ADMIN, ['admin'])
        await t2.app.inject({ method: 'POST', url: '/v1/settings/custom-fields', headers: { authorization: a, 'idempotency-key': randomUUID() }, payload: { entity: 'account', key: 'dlouhy', type: 'long_text', label: 'D' } })
        const big = await t2.app.inject({ method: 'POST', url: '/v1/accounts', headers: { authorization: a, 'idempotency-key': randomUUID() }, payload: { name: 'Velká', owner_id: ADMIN, custom: { dlouhy: 'x'.repeat(2000) } } })
        expect(big.statusCode).toBe(422)
        expect(errorsOf(big)).toEqual(['custom'])
      } finally {
        await t2.close()
      }
    })
  })

  describe('povinnost, výchozí hodnota a archivace', () => {
    let required: { id: string }
    let archived: { id: string }
    beforeAll(async () => {
      required = await field({ entity: 'lead', key: 'segment', type: 'picklist', label: 'Segment', required: true, options: [{ code: 'smb', label: 'Malé firmy' }, { code: 'ent', label: 'Velké firmy' }] })
      await field({ entity: 'lead', key: 'newsletter', type: 'boolean', label: 'Newsletter', default_value: true })
      archived = await field({ entity: 'lead', key: 'stare_pole', type: 'text', label: 'Staré' })
    })
    const lead = (custom?: object) => req('sales', 'POST', '/v1/leads', { last_name: 'Novák', company_name: 'Lead s.r.o.', source: 'web', owner_id: SALES, ...(custom ? { custom } : {}) })

    it('povinné pole bez hodnoty vrací 422, výchozí hodnota se doplní při založení', async () => {
      const missing = await lead()
      expect(missing.statusCode).toBe(422)
      expect(errorsOf(missing)).toContain('custom.segment')
      const ok = await lead({ segment: 'smb', stare_pole: 'hodnota' })
      expect(ok.statusCode, ok.body).toBe(201)
      expect(ok.json().lead.custom).toEqual({ segment: 'smb', newsletter: true, stare_pole: 'hodnota' })
    })

    it('povinné pole nejde vymazat, archivované pole drží hodnoty a novou nepřijme', async () => {
      const created = (await lead({ segment: 'ent', stare_pole: 'drží' })).json().lead
      const nul = await req('sales', 'PATCH', `/v1/leads/${created.id}`, { custom: { segment: null } }, `"${created.version}"`)
      expect(nul.statusCode).toBe(422)
      expect(errorsOf(nul)).toEqual(['custom.segment'])
      const meta = (await req('admin', 'GET', `/v1/settings/custom-fields/${archived.id}`)).json()
      expect((await patchField(archived.id, meta.version, { status: 'archived' })).statusCode).toBe(200)
      const read = (await req('sales', 'GET', `/v1/leads/${created.id}`)).json()
      expect(read.custom.stare_pole).toBe('drží')
      const sameBack = await req('sales', 'PATCH', `/v1/leads/${created.id}`, { custom: { stare_pole: 'drží', newsletter: false } }, `"${read.version}"`)
      expect(sameBack.statusCode).toBe(200)
      const changed = await req('sales', 'PATCH', `/v1/leads/${created.id}`, { custom: { stare_pole: 'nové' } }, `"${sameBack.json().version}"`)
      expect(changed.statusCode).toBe(422)
      expect(errorsOf(changed)).toEqual(['custom.stare_pole'])
      // Nové povinné pole nepůsobí zpětně: úprava jiného pole starého záznamu projde.
      const later = await field({ entity: 'lead', key: 'pozdni_povinne', type: 'text', label: 'Pozdě' })
      expect((await patchField(later.id, 1, { required: true })).statusCode).toBe(200)
      expect((await req('sales', 'PATCH', `/v1/leads/${created.id}`, { first_name: 'Jan' }, `"${sameBack.json().version}"`)).statusCode).toBe(200)
      expect((await patchField(later.id, 2, { required: false })).statusCode).toBe(200)
      void required
    })

    it('konverze leadu založí firmu, kontakt i obchod s výchozími hodnotami a povinnost nevynucuje', async () => {
      const req1 = await field({ entity: 'account', key: 'povinne_konverze', type: 'text', label: 'Povinné' })
      expect((await patchField(req1.id, 1, { required: true })).statusCode).toBe(200)
      const created = (await lead({ segment: 'smb' })).json().lead
      const q = await req('sales', 'POST', `/v1/leads/${created.id}/status`, { status: 'qualified' }, `"${created.version}"`)
      expect(q.statusCode, q.body).toBe(200)
      const conv = await req('sales', 'POST', `/v1/leads/${created.id}/convert`, { deal_amount: { amount: '1000.00', currency: 'CZK' }, pipeline_id: pipeline.id }, `"${q.json().version}"`)
      expect(conv.statusCode, conv.body).toBe(200)
      const acc = (await req('sales', 'GET', `/v1/accounts/${conv.json().account_id}`)).json()
      expect(acc.custom).toEqual({ obor: 'it' })
      expect((await patchField(req1.id, 2, { status: 'archived' })).statusCode).toBe(200)
    })
  })

  describe('odkazy a rozsah dat', () => {
    let refField: string
    let foreign: string
    beforeAll(async () => {
      refField = (await field({ entity: 'deal', key: 'partner', type: 'record', ref_entity: 'account', label: 'Partner' })).key
      foreign = (await account(undefined, 'sales2', SALES2)).json().id
    })
    const deal = async (custom: object) => {
      const acc = (await account()).json()
      return req('sales', 'POST', '/v1/deals', { name: 'Obchod', account_id: acc.id, pipeline_id: pipeline.id, stage_id: pipeline.stages[0]!.id, amount: { amount: '100.00', currency: 'CZK' }, owner_id: SALES, custom })
    }

    it('odkaz na záznam mimo rozsah dat, neexistující nebo archivovaný vrací 422', async () => {
      const out = await deal({ [refField]: foreign })
      expect(out.statusCode).toBe(422)
      expect(errorsOf(out)).toEqual([`custom.${refField}`])
      expect((await deal({ [refField]: randomUUID() })).statusCode).toBe(422)
      const mine = (await account()).json()
      expect((await req('sales', 'POST', `/v1/accounts/${mine.id}/archive`, {}, `"${mine.version}"`)).statusCode).toBe(200)
      expect((await deal({ [refField]: mine.id })).statusCode).toBe(422)
    })

    it('čtení odkazu mimo rozsah ukáže nedostupný záznam, v rozsahu popisek', async () => {
      const mine = (await account()).json()
      const created = await deal({ [refField]: mine.id })
      expect(created.statusCode, created.body).toBe(201)
      // Firma pak přejde na jiného vlastníka a obchodník ji už nevidí. Hodnota zůstává, popisek je restricted.
      const fresh = (await req('admin', 'GET', `/v1/accounts/${mine.id}`)).json()
      expect((await req('admin', 'PATCH', `/v1/accounts/${mine.id}`, { owner_id: SALES2 }, `"${fresh.version}"`)).statusCode).toBe(200)
      const labels = await req('sales', 'GET', `/v1/custom-fields/ref-labels?kind=account&ids=${mine.id}`)
      expect(labels.statusCode).toBe(200)
      expect(labels.json().items).toEqual([{ id: mine.id, label: null, restricted: true }])
      const adminLabels = await req('admin', 'GET', `/v1/custom-fields/ref-labels?kind=account&ids=${mine.id}`)
      expect(adminLabels.json().items[0].label).toBe(mine.name)
      // Formulář smí poslat nezměněný odkaz, který uživatel už nevidí.
      const d = created.json()
      const same = await req('sales', 'PATCH', `/v1/deals/${d.id}`, { name: 'Přejmenovaný', custom: { [refField]: mine.id } }, `"${d.version}"`)
      expect(same.statusCode, same.body).toBe(200)
    })

    it('hodnoty se čtou i zapisují s oprávněním entity, bi je jen čte', async () => {
      const acc = (await account({ obor: 'energetika' })).json()
      const read = await req('bi', 'GET', `/v1/accounts/${acc.id}`)
      expect(read.json().custom.obor).toBe('energetika')
      const write = await req('bi', 'PATCH', `/v1/accounts/${acc.id}`, { custom: { obor: 'it' } }, `"${acc.version}"`)
      expect(write.statusCode).toBe(403)
    })
  })

  describe('souběžnost a cache', () => {
    it('If-Match na záznamu pokrývá i vlastní pole', async () => {
      const acc = (await account({ obor: 'it' })).json()
      expect((await req('sales', 'PATCH', `/v1/accounts/${acc.id}`, { custom: { obor: 'energetika' } }, `"${acc.version}"`)).statusCode).toBe(200)
      expect((await req('sales', 'PATCH', `/v1/accounts/${acc.id}`, { custom: { obor: 'strojirenstvi' } }, `"${acc.version}"`)).statusCode).toBe(412)
    })

    it('změna metadat počká na rozběhnutý zápis hodnot a další zápis platí podle nových metadat', async () => {
      const f = await field({ entity: 'account', key: 'soubeh', type: 'text', label: 'Souběh' })
      const acc = (await account()).json()
      // Zápis hodnot drží sdílený zámek metadat entity do konce transakce, archivace pole čeká.
      const tx = await t.db.transaction().setIsolationLevel('read committed')
      let archivedAt = 0
      let release!: () => void
      const held = new Promise<void>((r) => (release = r))
      const holder = tx.execute(async (trx) => {
        await trx.selectFrom('platform.custom_fields').select('id').where('entity', '=', 'account').forShare().execute()
        await held
      })
      const archive = patchField(f.id, 1, { status: 'archived' }).then((r) => {
        archivedAt = Date.now()
        return r
      })
      await new Promise((r) => setTimeout(r, 300))
      expect(archivedAt).toBe(0)
      const releasedAt = Date.now()
      release()
      await holder
      expect((await archive).statusCode).toBe(200)
      expect(archivedAt).toBeGreaterThanOrEqual(releasedAt)
      const after = await req('sales', 'PATCH', `/v1/accounts/${acc.id}`, { custom: { soubeh: 'x' } }, `"${acc.version}"`)
      expect(after.statusCode).toBe(422)
    })

    it('nové pole se ve schématu druhé instance projeví přes pg_notify i s hodinovou cache', async () => {
      const a = await createTestApp(DATABASE_URL!, { cacheSeconds: 3600, settingsListener: {} })
      try {
        const b = await a.instance({ cacheSeconds: 3600, settingsListener: {} })
        const admin = await a.signIn(ADMIN, ['admin'])
        const schema = (inst: { app: TestApp['app'] }) => inst.app.inject({ method: 'GET', url: '/v1/custom-fields/schemas/deal', headers: { authorization: admin } })
        expect((await schema(b)).json().fields).toEqual([])
        const created = await a.app.inject({ method: 'POST', url: '/v1/settings/custom-fields', headers: { authorization: admin, 'idempotency-key': randomUUID() }, payload: { entity: 'deal', key: 'z_jine_instance', type: 'date', label: 'Datum' } })
        expect(created.statusCode).toBe(201)
        const started = Date.now()
        let keys: string[] = []
        while (Date.now() - started < 5000) {
          keys = (await schema(b)).json().fields.map((f: { key: string }) => f.key)
          if (keys.length) break
          await new Promise((r) => setTimeout(r, 50))
        }
        expect(keys).toEqual(['z_jine_instance'])
        // Zápis hodnoty v druhé instanci metadata z cache nepoužívá, čte je v transakci.
        const accRes = await b.app.inject({ method: 'POST', url: '/v1/accounts', headers: { authorization: admin, 'idempotency-key': randomUUID() }, payload: { name: 'B', owner_id: ADMIN } })
        const dealRes = await b.app.inject({ method: 'POST', url: '/v1/pipelines', headers: { authorization: admin, 'idempotency-key': randomUUID() }, payload: { name: 'P', stages: [{ name: 'S', probability: 0.1, forecast_category: 'pipeline', order: 1 }, { name: 'W', probability: 1, forecast_category: 'closed', order: 2, is_won: true }, { name: 'L', probability: 0, forecast_category: 'closed', order: 3, is_lost: true }] } })
        const p = dealRes.json()
        const d = await b.app.inject({ method: 'POST', url: '/v1/deals', headers: { authorization: admin, 'idempotency-key': randomUUID() }, payload: { name: 'D', account_id: accRes.json().id, pipeline_id: p.id, stage_id: p.stages[0].id, amount: { amount: '1.00', currency: 'CZK' }, owner_id: ADMIN, custom: { z_jine_instance: '2027-01-15' } } })
        expect(d.statusCode, d.body).toBe(201)
        expect(d.json().custom).toEqual({ z_jine_instance: '2027-01-15' })
      } finally {
        await a.close()
      }
    })
  })

  describe('výmaz, události a logy', () => {
    it('výmaz kontaktu vymaže vlastní pole, u obchodu jen pole s osobním údajem', async () => {
      await field({ entity: 'contact', key: 'rodne_misto', type: 'text', label: 'Rodné místo', personal: true })
      const dealPersonal = await field({ entity: 'deal', key: 'kontakt_soukromy', type: 'text', label: 'Soukromý telefon', personal: true })
      await field({ entity: 'deal', key: 'priorita', type: 'boolean', label: 'Priorita' })
      // Archivace osobního pole hodnoty nemaže, výmaz je musí najít i tak.
      const acc = (await account()).json()
      const c = await req('sales', 'POST', '/v1/contacts', { last_name: 'Subjekt', account_id: acc.id, owner_id: SALES, custom: { rodne_misto: 'Brno', t_bool: true } })
      expect(c.statusCode, c.body).toBe(201)
      const contactId = c.json().id
      const d = await req('sales', 'POST', '/v1/deals', { name: 'Obchod subjektu', account_id: acc.id, primary_contact_id: contactId, pipeline_id: pipeline.id, stage_id: pipeline.stages[0]!.id, amount: { amount: '100.00', currency: 'CZK' }, owner_id: SALES, custom: { kontakt_soukromy: '+420777000111', priorita: true } })
      expect(d.statusCode, d.body).toBe(201)
      expect((await patchField(dealPersonal.id, 1, { status: 'archived' })).statusCode).toBe(200)
      const request = await req('admin', 'POST', '/v1/privacy/erasure-requests', { subject_type: 'contact', subject_id: contactId, reason_code: 'subject_request' })
      expect(request.statusCode, request.body).toBe(201)
      const r = request.json()
      const approve = await req('admin2', 'POST', `/v1/privacy/erasure-requests/${r.id}/decision`, { decision: 'approve' }, `"${r.version}"`)
      expect(approve.statusCode, approve.body).toBe(200)
      await t.deliver()
      const status = (await req('admin', 'GET', `/v1/privacy/erasure-requests/${r.id}`)).json().status
      expect(status).toBe('completed')
      const contact = await t.db.selectFrom('core.contacts').select('custom').where('id', '=', contactId).executeTakeFirstOrThrow()
      expect(contact.custom).toEqual({})
      const dealRow = await t.db.selectFrom('deals.deals').select('custom').where('id', '=', d.json().id).executeTakeFirstOrThrow()
      expect(dealRow.custom).toEqual({ priorita: true })
    })

    it('hodnoty vlastních polí nejsou v žádné události ani v logu', async () => {
      const secret = `tajne${randomUUID().slice(0, 8)}`
      await field({ entity: 'account', key: 'tajny_text', type: 'text', label: 'Tajné', personal: true })
      const acc = (await account({ tajny_text: secret })).json()
      await req('sales', 'PATCH', `/v1/accounts/${acc.id}`, { custom: { tajny_text: `${secret}2` } }, `"${acc.version}"`)
      // Odmítnutý zápis s hodnotou také nic nezaloguje.
      await account({ tajny_text: `${secret}${'x'.repeat(300)}` })
      await t.deliver()
      const outbox = await t.db.selectFrom('platform.outbox').select('data').execute()
      expect(outbox.some((e) => JSON.stringify(e.data).includes(secret))).toBe(false)
      const audit = await t.db.selectFrom('platform.audit_events').selectAll().execute()
      expect(audit.some((a) => JSON.stringify(a).includes(secret))).toBe(false)
      expect(logs.length).toBeGreaterThan(0)
      expect(logs.some((l) => l.includes(secret))).toBe(false)
    })
  })
})
