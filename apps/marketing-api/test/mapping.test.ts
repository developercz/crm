import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildCatalog, convert } from '../src/modules/crm_connector/mapping.js'
import { recordFieldFromApi } from '../src/modules/crm_connector/client.js'
import { createTestEnv, TENANT, type TestEnv } from './helpers.js'

const C1 = 'c3000000-0000-4000-8000-000000000001'
const C2 = 'c3000000-0000-4000-8000-000000000002'
const L1 = 'd3000000-0000-4000-8000-000000000001'
const MK_CLIENT = 'aa000000-0000-4000-8000-000000000001'
const OTHER_CLIENT = 'aa000000-0000-4000-8000-000000000002'

// Převod hodnot polí CRM na atributy bez sítě a databáze (ADR-266, ADR-267).
describe('převod a katalog polí CRM', () => {
  it('převede podporované typy a nepřijatou hodnotu vrátí s kódem varování', () => {
    expect(convert('Praha', 'string', 'string', null)).toEqual({ kind: 'value', value: 'Praha' })
    expect(convert('x'.repeat(1001), 'string', 'string', null)).toEqual({ kind: 'rejected', code: 'text_too_long' })
    expect(convert('12.50', 'number', 'number', null)).toEqual({ kind: 'value', value: 12.5 })
    expect(convert(' 42 ', 'string', 'number', null)).toEqual({ kind: 'value', value: 42 })
    expect(convert('dvanáct', 'string', 'number', null)).toEqual({ kind: 'rejected', code: 'not_a_number' })
    expect(convert('1234567890123456', 'number', 'number', null)).toEqual({ kind: 'rejected', code: 'number_out_of_range' })
    expect(convert({ amount: '1500.00', currency: 'CZK' }, 'money', 'number', 'CZK')).toEqual({ kind: 'value', value: 1500 })
    expect(convert({ amount: '60.00', currency: 'EUR' }, 'money', 'number', 'CZK')).toEqual({ kind: 'rejected', code: 'other_currency' })
    expect(convert('TRUE', 'string', 'boolean', null)).toEqual({ kind: 'value', value: true })
    expect(convert('ano', 'string', 'boolean', null)).toEqual({ kind: 'rejected', code: 'not_a_boolean' })
    expect(convert(true, 'boolean', 'string', null)).toEqual({ kind: 'value', value: 'true' })
    expect(convert('2026-02-30', 'string', 'date', null)).toEqual({ kind: 'rejected', code: 'not_a_date' })
    expect(convert('2026-02-28', 'date', 'date', null)).toEqual({ kind: 'value', value: '2026-02-28' })
    expect(convert('2026-12-31T10:00:00+01:00', 'datetime', 'datetime', null)).toEqual({ kind: 'value', value: '2026-12-31T09:00:00.000Z' })
    expect(convert('31. 12. 2026', 'string', 'datetime', null)).toEqual({ kind: 'rejected', code: 'not_a_datetime' })
    expect(convert(['a', 'b'], 'multi_enum', 'string_list', null)).toEqual({ kind: 'value', value: ['a', 'b'] })
    expect(convert(Array.from({ length: 101 }, (_, i) => `v${i}`), 'multi_enum', 'string_list', null)).toEqual({ kind: 'rejected', code: 'list_too_long' })
    expect(convert({ x: 1 }, 'string', 'string', null)).toEqual({ kind: 'rejected', code: 'unexpected_type' })
    for (const empty of [null, undefined, '', []]) expect(convert(empty, 'string', 'string', null)).toEqual({ kind: 'empty' })
  })

  it('katalog bere příznak osobního údaje z CRM, posoudí minimalizaci a pole spravovaná Marketingem', () => {
    const catalog = buildCatalog(
      'contact',
      [
        { key: 'first_name', source: 'standard', type: 'string', archived: false, personal: true },
        { key: 'email', source: 'standard', type: 'string', archived: false, personal: true },
        { key: 'phone', source: 'standard', type: 'string', archived: false, personal: true },
        { key: 'status', source: 'standard', type: 'enum', archived: false, personal: false },
        { key: 'nove_pole', source: 'standard', type: 'string', archived: false, personal: true },
        { key: 'custom.segment', source: 'custom', type: 'enum', archived: false, personal: false },
        { key: 'custom.poznamka', source: 'custom', type: 'string', archived: false, personal: true },
        { key: 'custom.skore', source: 'custom', type: 'number', archived: false, personal: false },
        { key: 'custom.erp_skore', source: 'custom', type: 'number', archived: false, personal: false },
        { key: 'custom.stare', source: 'custom', type: 'string', archived: true, personal: false },
        { key: 'custom.bez_metadat', source: 'custom', type: 'string', archived: false, personal: false },
      ],
      [
        { key: 'segment', type: 'picklist', label: 'Segment', labelTranslations: { en: 'Segment' }, personal: false, archived: false, ownerClientId: null, writable: true },
        { key: 'poznamka', type: 'long_text', label: 'Poznámka', labelTranslations: {}, personal: true, archived: false, ownerClientId: null, writable: true },
        { key: 'skore', type: 'number', label: 'Skóre', labelTranslations: {}, personal: false, archived: false, ownerClientId: MK_CLIENT, writable: true },
        { key: 'erp_skore', type: 'number', label: 'Skóre ERP', labelTranslations: {}, personal: false, archived: false, ownerClientId: OTHER_CLIENT, writable: false },
        { key: 'stare', type: 'text', label: 'Staré', labelTranslations: {}, personal: false, archived: true, ownerClientId: null, writable: true },
      ],
    )
    const by = Object.fromEntries(catalog.map((f) => [f.key, f]))
    expect(by.first_name).toMatchObject({ personal: true, mappable: true, target_types: ['string', 'number', 'boolean', 'date', 'datetime'] })
    expect(by.email).toMatchObject({ mappable: false, not_mappable_reason: 'subscriber_address', target_types: [] })
    expect(by.phone).toMatchObject({ mappable: false, not_mappable_reason: 'not_needed_for_email' })
    expect(by.status).toMatchObject({ personal: false, mappable: true, target_types: ['string'] })
    expect(by.nove_pole).toMatchObject({ personal: true, mappable: true })
    expect(by['custom.segment']).toMatchObject({ personal: false, label: 'Segment', label_translations: { en: 'Segment' }, custom_type: 'picklist', mappable: true })
    expect(by['custom.poznamka']).toMatchObject({ mappable: false, not_mappable_reason: 'free_text' })
    expect(by['custom.skore']).toMatchObject({ mappable: false, not_mappable_reason: 'managed_by_marketing' })
    expect(by['custom.erp_skore']).toMatchObject({ mappable: true })
    expect(by['custom.stare']).toMatchObject({ mappable: false, not_mappable_reason: 'archived' })
    // Vlastní pole bez metadat ve schématu je osobní údaj, i když katalog polí příznak nenese (fail-closed).
    expect(by['custom.bez_metadat']).toMatchObject({ personal: true, mappable: true })
    // Příznak určuje CRM (ADR-281): jméno označené v CRM jako neosobní by se přeneslo bez potvrzení, proto se seznam
    // v Marketingu nevede a rozhoduje jen CRM.
    expect(buildCatalog('contact', [{ key: 'first_name', source: 'standard', type: 'string', archived: false, personal: false }], [])[0]).toMatchObject({ personal: false })
    // Odpověď CRM bez příznaku je osobní údaj (starší verze kontraktu CRM nebo chyba).
    expect(recordFieldFromApi({ key: 'nove', source: 'standard', type: 'string' })).toMatchObject({ personal: true })
    expect(recordFieldFromApi({ key: 'stav', source: 'standard', type: 'enum', personal: false })).toMatchObject({ personal: false })
  })
})

// Mapování polí CRM na atributy odběratele přes API, synchronizaci, náhled a přepočet (ADR-265 až ADR-268).
describe('mapování polí CRM', () => {
  let env: TestEnv
  let api: FastifyInstance
  let inbound: FastifyInstance
  let auth: Record<string, string>
  const envs: TestEnv[] = []

  beforeEach(async () => {
    env = await createTestEnv()
    envs.push(env)
    api = await env.app('api')
    inbound = await env.app('inbound')
    auth = { authorization: `Bearer ${await env.token()}` }
    env.crm.recordFields.contact = [
      { key: 'first_name', source: 'standard', type: 'string', archived: false, personal: true },
      { key: 'email', source: 'standard', type: 'string', archived: false, personal: true },
      { key: 'status', source: 'standard', type: 'enum', archived: false, personal: false },
      { key: 'custom.segment', source: 'custom', type: 'enum', archived: false, personal: false },
      { key: 'custom.obrat', source: 'custom', type: 'money', archived: false, personal: false },
      { key: 'custom.zamestnanci', source: 'custom', type: 'string', archived: false, personal: false },
    ]
    env.crm.customFields.contact = [
      { key: 'segment', type: 'picklist', label: 'Segment', labelTranslations: {}, personal: false, archived: false, ownerClientId: null, writable: true },
      { key: 'obrat', type: 'money', label: 'Obrat', labelTranslations: {}, personal: false, archived: false, ownerClientId: null, writable: true },
      { key: 'zamestnanci', type: 'text', label: 'Počet zaměstnanců', labelTranslations: {}, personal: false, archived: false, ownerClientId: null, writable: true },
    ]
    env.crm.recordFields.lead = [
      { key: 'company_name', source: 'standard', type: 'string', archived: false, personal: true },
      { key: 'custom.segment', source: 'custom', type: 'enum', archived: false, personal: false },
    ]
    env.crm.customFields.lead = [{ key: 'segment', type: 'picklist', label: 'Segment', labelTranslations: {}, personal: false, archived: false, ownerClientId: null, writable: true }]
  })
  afterAll(async () => {
    for (const e of envs) await e.dispose()
  })

  const deliver = (type: string, recordType: string, id: string, version: number) => {
    const w = env.crmWebhook({ id: `d_${Math.random()}`, type, version: 1, timestamp: new Date().toISOString(), data: { event_id: 'x', record_type: recordType, record_id: id, record_version: version } })
    return inbound.inject({ method: 'POST', url: `/v1/inbound/crm/${TENANT}/webhooks`, headers: w.headers, payload: w.payload })
  }
  const loadCatalog = async () => {
    for (const entity of ['contact', 'lead']) expect((await api.inject({ method: 'POST', url: `/v1/crm-fields/${entity}/refresh`, headers: auth })).statusCode).toBe(202)
    await env.drain()
  }
  const createMapping = (body: Record<string, unknown>, headers = auth) => api.inject({ method: 'POST', url: '/v1/crm-field-mappings', headers, payload: { label: 'Atribut', purposes: ['segmentation'], ...body } })
  const subscriberOf = async (email: string) => (await env.tx((tx) => tx.selectFrom('audience.subscribers').select('id').where('email', '=', email).executeTakeFirstOrThrow())).id
  const detail = async (id: string) => (await api.inject({ method: 'GET', url: `/v1/subscribers/${id}`, headers: auth })).json()

  it('katalog načte worker, API do CRM nevolá a výpadek ukáže jen kód chyby', async () => {
    const empty = (await api.inject({ method: 'GET', url: '/v1/crm-fields/contact', headers: auth })).json()
    expect(empty).toEqual({ entity: 'contact', fields: [], fetched_at: null, error_code: null, refresh_pending: false })
    env.crm.failCatalog = true
    await api.inject({ method: 'POST', url: '/v1/crm-fields/contact/refresh', headers: auth })
    const pending = (await api.inject({ method: 'GET', url: '/v1/crm-fields/contact', headers: auth })).json()
    expect(pending.refresh_pending).toBe(true)
    await env.drain()
    expect((await api.inject({ method: 'GET', url: '/v1/crm-fields/contact', headers: auth })).json()).toMatchObject({ fetched_at: null, error_code: 'crm_503', refresh_pending: false })
    env.crm.failCatalog = false
    await loadCatalog()
    const catalog = (await api.inject({ method: 'GET', url: '/v1/crm-fields/contact', headers: auth })).json()
    expect(catalog.error_code).toBeNull()
    expect(catalog.fields.map((f: { key: string; mappable: boolean }) => [f.key, f.mappable])).toEqual([
      ['first_name', true],
      ['email', false],
      ['status', true],
      ['custom.segment', true],
      ['custom.obrat', true],
      ['custom.zamestnanci', true],
    ])
    // Analytik katalog vidí, načíst ho nesmí.
    const analyst = { authorization: `Bearer ${await env.token({ roles: ['analyst'] })}` }
    expect((await api.inject({ method: 'GET', url: '/v1/crm-fields/contact', headers: analyst })).statusCode).toBe(200)
    expect((await api.inject({ method: 'POST', url: '/v1/crm-fields/contact/refresh', headers: analyst })).statusCode).toBe(403)
  })

  it('úloha workeru načte katalog podle politiky a výpadek ji zkusí znovu dřív', async () => {
    env.crm.failCatalog = true
    await env.scheduler().runDue()
    const run = await env.tx((tx) => tx.selectFrom('platform.job_runs').select(['last_error_code', 'next_run_at']).where('job', '=', 'crm_connector.field_catalog').executeTakeFirstOrThrow())
    expect(run.last_error_code).toBe('crm_503')
    expect(run.next_run_at.getTime() - Date.now()).toBeLessThanOrEqual(300_000)
    env.crm.failCatalog = false
    await env.tx((tx) => tx.updateTable('platform.job_runs').set({ next_run_at: new Date(Date.now() - 1000) }).execute())
    await env.scheduler().runDue()
    expect((await api.inject({ method: 'GET', url: '/v1/crm-fields/lead', headers: auth })).json().fields).toHaveLength(2)
  })

  it('založení mapování ověří katalog, minimalizaci, potvrzení osobního údaje, převod, měnu a jedinečnost', async () => {
    expect((await createMapping({ crm_entity: 'contact', crm_field: 'custom.segment', attribute_key: 'segment', attribute_type: 'string' })).json().detail).toBe('Pole z CRM ještě nejsou načtená. Načtěte je a zkuste to znovu.')
    await loadCatalog()
    const err = async (body: Record<string, unknown>) => {
      const r = await createMapping(body)
      return [r.statusCode, r.json().errors?.[0]?.field ?? null, r.json().errors?.[0]?.message ?? r.json().detail]
    }
    expect(await err({ crm_entity: 'contact', crm_field: 'email', attribute_key: 'adresa', attribute_type: 'string' })).toEqual([422, 'crm_field', 'Pole email nejde mapovat.'])
    expect(await err({ crm_entity: 'contact', crm_field: 'custom.neni', attribute_key: 'x1', attribute_type: 'string' })).toEqual([422, 'crm_field', 'Pole custom.neni v CRM není.'])
    expect(await err({ crm_entity: 'contact', crm_field: 'first_name', attribute_key: 'jmeno', attribute_type: 'string' })).toEqual([422, 'personal_data_acknowledged', 'Pole je osobní údaj. Potvrďte, že ho segmentace nebo personalizace potřebuje.'])
    expect(await err({ crm_entity: 'contact', crm_field: 'custom.segment', attribute_key: 'segment', attribute_type: 'number' })).toEqual([422, 'attribute_type', 'Hodnotu typu enum nejde převést na number.'])
    expect(await err({ crm_entity: 'contact', crm_field: 'custom.obrat', attribute_key: 'obrat', attribute_type: 'number' })).toEqual([422, 'currency', 'U částky zadejte měnu.'])
    expect(await err({ crm_entity: 'contact', crm_field: 'status', attribute_key: 'stav', attribute_type: 'string', currency: 'CZK' })).toEqual([422, 'currency', 'Měna patří jen k poli s částkou.'])
    expect(await err({ crm_entity: 'contact', crm_field: 'status', attribute_key: 'stav', attribute_type: 'string', purposes: [] })).toEqual([422, 'purposes', 'Vyberte aspoň 1 položek.'])
    const ok = await createMapping({ crm_entity: 'contact', crm_field: 'first_name', attribute_key: 'jmeno', attribute_type: 'string', purposes: ['personalization'], personal_data_acknowledged: true })
    expect(ok.statusCode).toBe(201)
    expect(ok.json()).toMatchObject({ crm_entity: 'contact', crm_field: 'first_name', attribute_key: 'jmeno', personal: true, purposes: ['personalization'], status: 'active', warnings: { records: 0, by_code: {} } })
    expect(await err({ crm_entity: 'contact', crm_field: 'first_name', attribute_key: 'jmeno2', attribute_type: 'string', personal_data_acknowledged: true })).toEqual([409, null, 'Pole first_name už je mapované.'])
    expect(await err({ crm_entity: 'contact', crm_field: 'status', attribute_key: 'jmeno', attribute_type: 'string' })).toEqual([409, null, 'Atribut jmeno už má z této entity zdroj.'])
    // Stejný atribut z leadu je druhý zdroj se stejným typem, jiný typ je konflikt.
    expect(await err({ crm_entity: 'lead', crm_field: 'custom.segment', attribute_key: 'jmeno', attribute_type: 'string' })).toEqual([201, null, undefined])
    expect(await err({ crm_entity: 'contact', crm_field: 'custom.zamestnanci', attribute_key: 'jmeno_cislo', attribute_type: 'number' })).toEqual([201, null, undefined])
    expect(await err({ crm_entity: 'lead', crm_field: 'company_name', attribute_key: 'jmeno_cislo', attribute_type: 'string', personal_data_acknowledged: true })).toEqual([409, null, 'Atribut jmeno_cislo už existuje s typem number.'])
    // Citlivé oprávnění zápisu má jen admin, marketér mapování nezaloží a odmítnutí se audituje.
    const marketer = { authorization: `Bearer ${await env.token({ roles: ['marketer'], sub: '0b000000-0000-4000-8000-000000000002' })}` }
    expect((await createMapping({ crm_entity: 'contact', crm_field: 'status', attribute_key: 'stav', attribute_type: 'string' }, marketer)).statusCode).toBe(403)
    const audit = await env.tx((tx) => tx.selectFrom('audit.log').select(['action', 'entity_id', 'changed_fields']).orderBy('created_at').execute())
    expect(audit.filter((a) => a.action === 'crm.field_mapping_created')[0]).toEqual({ action: 'crm.field_mapping_created', entity_id: ok.json().id, changed_fields: ['contact.first_name', 'personalization', 'personal'] })
    expect(audit.at(-1)).toMatchObject({ action: 'permission.denied', entity_id: 'createCrmFieldMapping' })
  })

  it('mapování nepůsobí zpětně, platí od další změny záznamu a nepřevedená hodnota je varování bez hodnoty', async () => {
    await loadCatalog()
    env.crm.put({ type: 'contact', id: C1, version: 1, email: 'karel@example.com', raw: { custom: { segment: 'velkoobchod', zamestnanci: 'hodně' } } })
    await deliver('contact.created', 'contact', C1, 1)
    await env.drain()
    const sub = await subscriberOf('karel@example.com')
    const segment = (await createMapping({ crm_entity: 'contact', crm_field: 'custom.segment', attribute_key: 'segment', attribute_type: 'string' })).json()
    const staff = (await createMapping({ crm_entity: 'contact', crm_field: 'custom.zamestnanci', attribute_key: 'zamestnanci', attribute_type: 'number' })).json()
    // Stávající odběratel se nezmění, dokud se záznam v CRM nezmění nebo neproběhne přepočet.
    expect((await detail(sub)).attributes).toEqual([])
    await deliver('contact.updated', 'contact', C1, 1)
    await env.drain()
    expect((await detail(sub)).attributes).toEqual([])
    const worker = env.worker()
    env.crm.put({ type: 'contact', id: C1, version: 2, email: 'karel@example.com', raw: { custom: { segment: 'velkoobchod', zamestnanci: 'hodně' } } })
    await deliver('contact.updated', 'contact', C1, 2)
    for (let i = 0; i < 3; i++) await worker.runOnce()
    expect((await detail(sub)).attributes).toEqual([{ key: 'segment', type: 'string', value: 'velkoobchod', source_entity: 'contact', updated_at: expect.any(String) }])
    const listed = (await api.inject({ method: 'GET', url: '/v1/crm-field-mappings', headers: auth })).json().items
    expect(listed.find((m: { id: string }) => m.id === staff.id).warnings).toEqual({ records: 1, by_code: { not_a_number: 1 } })
    expect(listed.find((m: { id: string }) => m.id === segment.id).warnings).toEqual({ records: 0, by_code: {} })
    // Nepřevedená hodnota není v databázi, metrikách ani frontě.
    const dump = JSON.stringify([
      await env.tx((tx) => tx.selectFrom('crm_connector.mapping_warnings').selectAll().execute()),
      await env.tx((tx) => tx.selectFrom('platform.inbox').selectAll().execute()),
      await env.tx((tx) => tx.selectFrom('platform.outbox').selectAll().execute()),
      await env.tx((tx) => tx.selectFrom('audit.log').selectAll().execute()),
      await env.metrics.render(),
    ])
    expect(dump).not.toContain('hodně')
    expect(await env.metrics.render()).toContain('marketing_crm_attribute_values_total{code="not_a_number",outcome="rejected"} 1')
    // Opravená hodnota varování smaže, prázdná hodnota atribut odebere bez varování.
    env.crm.put({ type: 'contact', id: C1, version: 3, email: 'karel@example.com', raw: { custom: { zamestnanci: '120' } } })
    await deliver('contact.updated', 'contact', C1, 3)
    await env.drain()
    expect((await detail(sub)).attributes.map((a: { key: string; value: unknown }) => [a.key, a.value])).toEqual([['zamestnanci', 120]])
    expect(await env.tx((tx) => tx.selectFrom('crm_connector.mapping_warnings').selectAll().execute())).toEqual([])
  })

  it('hodnota z kontaktu má přednost před leadem a zrušení odkazu atributy odebere', async () => {
    await loadCatalog()
    await createMapping({ crm_entity: 'contact', crm_field: 'custom.segment', attribute_key: 'segment', attribute_type: 'string' })
    await createMapping({ crm_entity: 'lead', crm_field: 'custom.segment', attribute_key: 'segment', attribute_type: 'string' })
    env.crm.put({ type: 'lead', id: L1, version: 1, email: 'spolecna@example.com', raw: { custom: { segment: 'z_leadu' } } })
    await deliver('lead.created', 'lead', L1, 1)
    await env.drain()
    const sub = await subscriberOf('spolecna@example.com')
    expect((await detail(sub)).attributes.map((a: { value: unknown; source_entity: string }) => [a.value, a.source_entity])).toEqual([['z_leadu', 'lead']])
    env.crm.put({ type: 'contact', id: C1, version: 1, email: 'spolecna@example.com', raw: { custom: { segment: 'z_kontaktu' } } })
    await deliver('contact.created', 'contact', C1, 1)
    await env.drain()
    expect((await detail(sub)).attributes.map((a: { value: unknown; source_entity: string }) => [a.value, a.source_entity])).toEqual([['z_kontaktu', 'contact']])
    // Nová adresa kontaktu je nový odběratel, starý ztratí odkaz i hodnoty z kontaktu.
    env.crm.put({ type: 'contact', id: C1, version: 2, email: 'nova@example.com', raw: { custom: { segment: 'z_kontaktu' } } })
    await deliver('contact.updated', 'contact', C1, 2)
    await env.drain()
    expect((await detail(sub)).attributes.map((a: { value: unknown }) => a.value)).toEqual(['z_leadu'])
    expect((await detail(await subscriberOf('nova@example.com'))).attributes.map((a: { value: unknown }) => a.value)).toEqual(['z_kontaktu'])
  })

  it('náhled dopadu spočítá jen počty nad vzorkem, má denní strop a výpadek CRM skončí stavem failed', async () => {
    await loadCatalog()
    env.crm.pageSize = 100
    env.crm.put({ type: 'contact', id: C1, version: 1, email: 'a@example.com', raw: { custom: { obrat: { amount: '1000.00', currency: 'CZK' } } } })
    env.crm.put({ type: 'contact', id: C2, version: 1, email: 'b@example.com', raw: { custom: { obrat: { amount: '50.00', currency: 'EUR' } } } })
    env.crm.put({ type: 'contact', id: 'c3000000-0000-4000-8000-000000000003', version: 1, email: 'c@example.com', raw: {} })
    await deliver('contact.created', 'contact', C1, 1)
    await env.drain()
    const created = await api.inject({ method: 'POST', url: '/v1/crm-mapping-previews', headers: auth, payload: { crm_entity: 'contact', crm_field: 'custom.obrat', attribute_type: 'number', currency: 'CZK' } })
    expect(created.statusCode).toBe(202)
    expect(created.json().state).toBe('pending')
    await env.drain()
    const done = (await api.inject({ method: 'GET', url: `/v1/crm-mapping-previews/${created.json().id}`, headers: auth })).json()
    expect(done).toMatchObject({ state: 'done', sampled: 3, accepted: 1, empty: 1, rejected: { records: 1, by_code: { other_currency: 1 } }, linked_subscribers: 1, error_code: null })
    expect(JSON.stringify(done)).not.toContain('1000')
    // Náhled nic nezapíše, atributy ani mapování nevzniknou.
    expect(await env.tx((tx) => tx.selectFrom('audience.subscriber_attributes').selectAll().execute())).toEqual([])
    env.crm.down = true
    const failing = (await api.inject({ method: 'POST', url: '/v1/crm-mapping-previews', headers: auth, payload: { crm_entity: 'contact', crm_field: 'status', attribute_type: 'string' } })).json()
    await env.drain()
    expect((await api.inject({ method: 'GET', url: `/v1/crm-mapping-previews/${failing.id}`, headers: auth })).json()).toMatchObject({ state: 'failed', error_code: 'crm_unavailable' })
    await env.tx((tx) => tx.insertInto('settings.policies').values({ tenant_id: TENANT, key: 'crm_mapping_previews_per_day', value: '2', changed_by: null }).execute())
    const limited = await api.inject({ method: 'POST', url: '/v1/crm-mapping-previews', headers: auth, payload: { crm_entity: 'contact', crm_field: 'status', attribute_type: 'string' } })
    expect(limited.statusCode).toBe(429)
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0)
  })

  it('přepočet uplatní mapování na stávající odběratele, odebere hodnoty archivovaného mapování, audituje a běží jen jeden', async () => {
    await loadCatalog()
    env.crm.pageSize = 1
    env.crm.put({ type: 'contact', id: C1, version: 1, email: 'p1@example.com', raw: { status: 'active', custom: { segment: 'A' } } })
    env.crm.put({ type: 'contact', id: C2, version: 1, email: 'p2@example.com', raw: { status: 'active', custom: { segment: 'B', zamestnanci: 'mnoho' } } })
    env.crm.put({ type: 'lead', id: L1, version: 1, email: 'p3@example.com', raw: { custom: { segment: 'C' } } })
    await env.scheduler().runDue()
    const subs = [await subscriberOf('p1@example.com'), await subscriberOf('p2@example.com'), await subscriberOf('p3@example.com')]
    const status = (await createMapping({ crm_entity: 'contact', crm_field: 'status', attribute_key: 'stav', attribute_type: 'string' })).json()
    await createMapping({ crm_entity: 'contact', crm_field: 'custom.segment', attribute_key: 'segment', attribute_type: 'string' })
    await createMapping({ crm_entity: 'lead', crm_field: 'custom.segment', attribute_key: 'segment', attribute_type: 'string' })
    await createMapping({ crm_entity: 'contact', crm_field: 'custom.zamestnanci', attribute_key: 'zamestnanci', attribute_type: 'number' })
    for (const s of subs) expect((await detail(s)).attributes).toEqual([])
    const run = await api.inject({ method: 'POST', url: '/v1/crm-attribute-recalculations', headers: auth })
    expect(run.statusCode).toBe(202)
    expect((await api.inject({ method: 'POST', url: '/v1/crm-attribute-recalculations', headers: auth })).json().detail).toBe('Přepočet už běží.')
    await env.drain()
    const done = (await api.inject({ method: 'GET', url: `/v1/crm-attribute-recalculations/${run.json().id}`, headers: auth })).json()
    expect(done).toMatchObject({ state: 'done', records: 3, subscribers: 3, accepted: 5, rejected: 1, removed: 0, error_code: null })
    expect((await detail(subs[0]!)).attributes.map((a: { key: string; value: unknown }) => [a.key, a.value])).toEqual([
      ['segment', 'A'],
      ['stav', 'active'],
    ])
    expect((await detail(subs[2]!)).attributes.map((a: { key: string; value: unknown }) => [a.key, a.value])).toEqual([['segment', 'C']])
    // Archivace nepůsobí zpětně, hodnoty odebere až další přepočet.
    const current = (await api.inject({ method: 'GET', url: `/v1/crm-field-mappings/${status.id}`, headers: auth })).json()
    expect((await api.inject({ method: 'PATCH', url: `/v1/crm-field-mappings/${status.id}`, headers: { ...auth, 'if-match': `"${current.version}"` }, payload: { status: 'archived' } })).statusCode).toBe(200)
    expect((await detail(subs[0]!)).attributes.map((a: { key: string }) => a.key)).toEqual(['segment', 'stav'])
    const second = await api.inject({ method: 'POST', url: '/v1/crm-attribute-recalculations', headers: auth })
    await env.drain()
    expect((await api.inject({ method: 'GET', url: `/v1/crm-attribute-recalculations/${second.json().id}`, headers: auth })).json()).toMatchObject({ state: 'done', removed: 2 })
    expect((await detail(subs[0]!)).attributes.map((a: { key: string }) => a.key)).toEqual(['segment'])
    // Denní strop přepočtů (výchozí 2) a audit spuštění i dokončení bez hodnot.
    expect((await api.inject({ method: 'POST', url: '/v1/crm-attribute-recalculations', headers: auth })).statusCode).toBe(429)
    const audit = (await env.tx((tx) => tx.selectFrom('audit.log').select(['action', 'actor_type']).where('entity_type', '=', 'attribute_recalculation').orderBy('created_at').execute())).map((a) => `${a.actor_type}:${a.action}`)
    expect(audit).toEqual(['user:crm.attributes_recalculation_requested', 'system:crm.attributes_recalculated', 'user:crm.attributes_recalculation_requested', 'system:crm.attributes_recalculated'])
    const list = (await api.inject({ method: 'GET', url: '/v1/crm-attribute-recalculations', headers: auth })).json().items
    expect(list.map((r: { id: string }) => r.id)).toEqual([second.json().id, run.json().id])
  })

  it('výpadek CRM přepočet zopakuje a po vyčerpání pokusů skončí stavem failed s auditem', async () => {
    await loadCatalog()
    await env.tx((tx) => tx.insertInto('settings.policies').values({ tenant_id: TENANT, key: 'outbox_max_attempts', value: '2', changed_by: null }).execute())
    env.crm.down = true
    const run = (await api.inject({ method: 'POST', url: '/v1/crm-attribute-recalculations', headers: auth })).json()
    await env.drain()
    expect((await api.inject({ method: 'GET', url: `/v1/crm-attribute-recalculations/${run.id}`, headers: auth })).json().state).toBe('queued')
    await env.tx((tx) => tx.updateTable('platform.outbox').set({ available_at: new Date(Date.now() - 1000) }).execute())
    await env.drain()
    expect((await api.inject({ method: 'GET', url: `/v1/crm-attribute-recalculations/${run.id}`, headers: auth })).json()).toMatchObject({ state: 'failed', error_code: 'crm_unavailable' })
    expect((await env.tx((tx) => tx.selectFrom('audit.log').select('action').where('entity_id', '=', run.id).execute())).map((a) => a.action)).toContain('crm.attributes_recalculation_failed')
    // Po selhání jde spustit nový přepočet.
    env.crm.down = false
    expect((await api.inject({ method: 'POST', url: '/v1/crm-attribute-recalculations', headers: auth })).statusCode).toBe(202)
  })

  it('mapování, varování a přepočty jsou izolované podle tenanta', async () => {
    await loadCatalog()
    await createMapping({ crm_entity: 'contact', crm_field: 'status', attribute_key: 'stav', attribute_type: 'string' })
    await api.inject({ method: 'POST', url: '/v1/crm-attribute-recalculations', headers: auth })
    const other = '7e000000-0000-4000-8000-000000000002'
    for (const table of ['crm_connector.field_mappings', 'crm_connector.field_catalog', 'crm_connector.attribute_recalculations', 'audience.attributes'] as const) {
      expect((await env.tx((tx) => tx.selectFrom(table).selectAll().execute())).length, table).toBeGreaterThan(0)
      expect(await env.tx((tx) => tx.selectFrom(table).selectAll().execute(), other), table).toEqual([])
    }
  })
})
