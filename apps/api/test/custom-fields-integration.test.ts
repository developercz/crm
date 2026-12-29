import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { contract, createTestApp, type TestApp } from './helpers.js'

// Vlastní pole spravovaná integrací (ADR-235): hodnotu zapisuje jen klient z owner_client_id, uživatel a jiný klient ji jen
// čtou, schéma jim pole k zápisu nenabídne, historie zapíše aktéra client a balíček konfigurace pole nepřenáší.
const DATABASE_URL = process.env.TEST_DATABASE_URL
const ADMIN = randomUUID()
const OWNER = randomUUID()

describe.skipIf(!DATABASE_URL)('pole spravovaná integrací (ADR-235)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  const clients: Record<string, { id: string; token: string }> = {}
  let scoreFieldId: string

  const send = (authorization: string, method: string, url: string, opts: { payload?: object; ifMatch?: number } = {}) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}), ...(opts.ifMatch !== undefined ? { 'if-match': `"${opts.ifMatch}"` } : {}) },
      ...(opts.payload ? { payload: opts.payload } : {}),
    })
  const register = async (name: string) => {
    const keycloak = `cf-${randomUUID().slice(0, 8)}`
    const res = await send(auth.admin!, 'POST', '/v1/settings/integration-clients', {
      payload: { name, keycloak_client_id: keycloak, permissions: ['crm:contacts:read', 'crm:contacts:write', 'crm:leads:read', 'crm:leads:write'], data_scope: 'own', owner_id: OWNER },
    })
    expect(res.statusCode, res.body).toBe(201)
    return { id: res.json().id as string, token: `Bearer ${await t.token(randomUUID(), [], { azp: keycloak, client_id: keycloak })}` }
  }
  const contact = async () => {
    const res = await send(auth.owner!, 'POST', '/v1/contacts', { payload: { last_name: 'Skórovaná', owner_id: OWNER } })
    expect(res.statusCode, res.body).toBe(201)
    return res.json() as { id: string; version: number }
  }

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!, { policies: { integration_quota_burst: 1000, integration_quota_per_minute: 6000 } })
    auth.admin = await t.signIn(ADMIN, ['admin'])
    auth.owner = await t.signIn(OWNER, ['sales'])
    clients.marketing = await register('Marketing')
    clients.other = await register('Jiná integrace')
  })
  afterAll(async () => {
    await t?.close()
  })

  it('metadata: vlastník musí existovat, pole nesmí být povinné ani mít výchozí hodnotu', async () => {
    expect((await send(auth.admin!, 'POST', '/v1/settings/custom-fields', { payload: { entity: 'contact', key: 'skore_x', type: 'number', label: 'Skóre', owner_client_id: randomUUID() } })).statusCode).toBe(422)
    const required = await send(auth.admin!, 'POST', '/v1/settings/custom-fields', { payload: { entity: 'contact', key: 'skore_y', type: 'number', label: 'Skóre', required: true, owner_client_id: clients.marketing!.id } })
    expect(required.statusCode).toBe(422)
    expect(required.json().errors.map((e: { field: string }) => e.field)).toContain('required')
    const withDefault = await send(auth.admin!, 'POST', '/v1/settings/custom-fields', { payload: { entity: 'contact', key: 'skore_z', type: 'number', label: 'Skóre', default_value: '0', owner_client_id: clients.marketing!.id } })
    expect(withDefault.statusCode).toBe(422)
    const created = await send(auth.admin!, 'POST', '/v1/settings/custom-fields', { payload: { entity: 'contact', key: 'mk_skore', type: 'number', label: 'Skóre', owner_client_id: clients.marketing!.id } })
    expect(created.statusCode, created.body).toBe(201)
    expect(contract.validateSchema('CustomField', created.json())).toEqual([])
    expect(created.json().owner_client_id).toBe(clients.marketing!.id)
    scoreFieldId = created.json().id
    const handover = await send(auth.admin!, 'POST', '/v1/settings/custom-fields', { payload: { entity: 'contact', key: 'mk_predani', type: 'picklist', label: 'Stav předání', options: [{ code: 'mql', label: 'MQL' }, { code: 'none', label: 'Bez předání' }], owner_client_id: clients.marketing!.id } })
    expect(handover.statusCode, handover.body).toBe(201)
  })

  it('schéma: vlastník pole zapisuje, uživatel a jiný klient ho dostanou jen ke čtení', async () => {
    const forUser = (await send(auth.owner!, 'GET', '/v1/custom-fields/schemas/contact')).json()
    expect(forUser.fields.find((f: { key: string }) => f.key === 'mk_skore')).toMatchObject({ owner_client_id: clients.marketing!.id, writable: false })
    expect(forUser.values_schema.properties.mk_skore).toBeUndefined()
    const forOwner = (await send(clients.marketing!.token, 'GET', '/v1/custom-fields/schemas/contact')).json()
    expect(forOwner.fields.find((f: { key: string }) => f.key === 'mk_skore')).toMatchObject({ writable: true })
    expect(forOwner.values_schema.properties.mk_skore).toBeDefined()
    const forOther = (await send(clients.other!.token, 'GET', '/v1/custom-fields/schemas/contact')).json()
    expect(forOther.values_schema.properties.mk_skore).toBeUndefined()
  })

  it('zápis: jen vlastník, uživatel a jiný klient dostanou 422 u pole, stejná hodnota projde a historie zapíše aktéra client', async () => {
    const c = await contact()
    const byOwner = await send(clients.marketing!.token, 'PATCH', `/v1/contacts/${c.id}`, { ifMatch: c.version, payload: { custom: { mk_skore: '42', mk_predani: 'mql' } } })
    expect(byOwner.statusCode, byOwner.body).toBe(200)
    expect(byOwner.json().custom).toMatchObject({ mk_skore: '42', mk_predani: 'mql' })
    const v = byOwner.json().version

    const byUser = await send(auth.owner!, 'PATCH', `/v1/contacts/${c.id}`, { ifMatch: v, payload: { custom: { mk_skore: '0' } } })
    expect(byUser.statusCode).toBe(422)
    expect(byUser.json().errors).toEqual([expect.objectContaining({ field: 'custom.mk_skore' })])
    const clear = await send(auth.owner!, 'PATCH', `/v1/contacts/${c.id}`, { ifMatch: v, payload: { custom: { mk_skore: null } } })
    expect(clear.statusCode).toBe(422)
    const byOther = await send(clients.other!.token, 'PATCH', `/v1/contacts/${c.id}`, { ifMatch: v, payload: { custom: { mk_predani: 'none' } } })
    expect(byOther.statusCode).toBe(422)
    expect(byOther.json().errors[0].field).toBe('custom.mk_predani')
    // Formulář posílá celé custom: hodnota shodná s uloženou projde a uživatel změní jiné pole.
    const same = await send(auth.owner!, 'PATCH', `/v1/contacts/${c.id}`, { ifMatch: v, payload: { phone: '+420601000002', custom: { mk_skore: '42' } } })
    expect(same.statusCode, same.body).toBe(200)
    // Uživatel nezaloží záznam s hodnotou pole spravovaného integrací.
    expect((await send(auth.owner!, 'POST', '/v1/contacts', { payload: { last_name: 'X', owner_id: OWNER, custom: { mk_skore: '1' } } })).statusCode).toBe(422)

    const history = (await send(auth.admin!, 'GET', `/v1/custom-fields/history/contact/${c.id}`)).json().items
    expect(history.filter((h: { field_key: string }) => h.field_key === 'mk_skore')).toEqual([expect.objectContaining({ actor_type: 'client', actor_id: clients.marketing!.id, new_value: '42' })])
    for (const h of history) expect(contract.validateSchema('CustomFieldHistoryEntry', h)).toEqual([])
  })

  it('předání pole uživatelům uvolní zápis, nový vlastník převezme zápis a nic se nemění zpětně', async () => {
    const c = await contact()
    const field = (await send(auth.admin!, 'GET', `/v1/settings/custom-fields/${scoreFieldId}`)).json()
    const released = await send(auth.admin!, 'PATCH', `/v1/settings/custom-fields/${scoreFieldId}`, { ifMatch: field.version, payload: { owner_client_id: clients.other!.id } })
    expect(released.statusCode, released.body).toBe(200)
    const audit = await t.db.selectFrom('platform.audit_events').select('changed_fields').where('entity_id', '=', scoreFieldId).where('action', '=', 'settings.custom_field_updated').execute()
    expect(audit.at(-1)!.changed_fields).toEqual(['owner_client_id'])
    expect((await send(clients.marketing!.token, 'PATCH', `/v1/contacts/${c.id}`, { ifMatch: c.version, payload: { custom: { mk_skore: '5' } } })).statusCode).toBe(422)
    expect((await send(clients.other!.token, 'PATCH', `/v1/contacts/${c.id}`, { ifMatch: c.version, payload: { custom: { mk_skore: '5' } } })).statusCode).toBe(200)
    const back = await send(auth.admin!, 'PATCH', `/v1/settings/custom-fields/${scoreFieldId}`, { ifMatch: released.json().version, payload: { owner_client_id: clients.marketing!.id } })
    expect(back.statusCode).toBe(200)
  })

  it('balíček konfigurace pole spravované integrací vynechá jako odkaz na data prostředí', async () => {
    const res = await send(auth.admin!, 'GET', '/v1/settings/config/export')
    expect(res.statusCode, res.body).toBe(200)
    const pkg = res.json()
    expect(pkg.items.filter((i: { kind: string }) => i.kind === 'custom_field').map((i: { key: string }) => i.key)).not.toContain('contact.mk_skore')
    expect(pkg.skipped).toEqual(expect.arrayContaining([{ kind: 'custom_field', key: 'contact.mk_skore', reason: 'environment_reference' }]))
  })

  it('mapování konverze odmítne pole spravované integrací jako zdroj i cíl a konverze přeskočí zdroj, který integrace převzala později (ADR-254)', async () => {
    const make = async (body: object) => {
      const r = await send(auth.admin!, 'POST', '/v1/settings/custom-fields', { payload: body })
      expect(r.statusCode, r.body).toBe(201)
      return r.json() as { id: string; version: number }
    }
    await make({ entity: 'lead', key: 'mk_lead_skore', type: 'text', label: 'Skóre leadu', owner_client_id: clients.marketing!.id })
    const leadNote = await make({ entity: 'lead', key: 'lead_poznamka', type: 'text', label: 'Poznámka leadu' })
    await make({ entity: 'contact', key: 'kontakt_poznamka', type: 'text', label: 'Poznámka kontaktu' })
    await make({ entity: 'contact', key: 'mk_kontakt_text', type: 'text', label: 'Text integrace', owner_client_id: clients.marketing!.id })
    const current = (await send(auth.admin!, 'GET', '/v1/settings/lead-conversion-mapping')).json()
    const put = (items: object[], version: number) => send(auth.admin!, 'PUT', '/v1/settings/lead-conversion-mapping', { ifMatch: version, payload: { items } })
    const bad = await put(
      [
        { lead_field: 'mk_lead_skore', target_entity: 'contact', target_field: 'kontakt_poznamka' },
        { lead_field: 'lead_poznamka', target_entity: 'contact', target_field: 'mk_kontakt_text' },
      ],
      current.version,
    )
    expect(bad.statusCode).toBe(422)
    expect(bad.json().errors.map((e: { field: string }) => e.field).sort()).toEqual(['items.0.lead_field', 'items.1.target_field'])
    const ok = await put([{ lead_field: 'lead_poznamka', target_entity: 'contact', target_field: 'kontakt_poznamka' }], current.version)
    expect(ok.statusCode, ok.body).toBe(200)

    // Hodnotu zapíše uživatel, pak pole převezme integrace. Uložené mapování se nemění, konverze hodnotu nepřenese a ohlásí.
    const lead = await send(auth.admin!, 'POST', '/v1/leads', { payload: { last_name: 'Konvertovaná', source: 'manual', company_name: 'Firma konverze', owner_id: OWNER, custom: { lead_poznamka: 'z leadu' } } })
    expect(lead.statusCode, lead.body).toBe(201)
    const l = lead.json().lead ?? lead.json()
    expect((await send(auth.admin!, 'PATCH', `/v1/settings/custom-fields/${leadNote.id}`, { ifMatch: leadNote.version, payload: { owner_client_id: clients.marketing!.id } })).statusCode).toBe(200)
    const q = await send(auth.admin!, 'POST', `/v1/leads/${l.id}/status`, { ifMatch: l.version, payload: { status: 'qualified' } })
    expect(q.statusCode, q.body).toBe(200)
    const conv = await send(auth.admin!, 'POST', `/v1/leads/${l.id}/convert`, { ifMatch: q.json().version, payload: { create_deal: false } })
    expect(conv.statusCode, conv.body).toBe(200)
    expect(conv.json().custom_fields_not_transferred).toEqual([{ entity: 'contact', key: 'kontakt_poznamka' }])
    const created = (await send(auth.admin!, 'GET', `/v1/contacts/${conv.json().contact_id}`)).json()
    expect(created.custom.kontakt_poznamka).toBeUndefined()
  })
})
