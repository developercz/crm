import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { contract, createTestApp, type TestApp } from './helpers.js'
import { changesBetween } from '../src/platform/custom-value-history.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const SALES = randomUUID()
const SALES2 = randomUUID()
const BI = randomUUID()
const ADMIN = randomUUID()
const ADMIN2 = randomUUID()

describe('změny hodnot pro historii (ADR-207)', () => {
  it('jen klíče s rozdílem, chybějící hodnota je null', () => {
    expect(changesBetween({ a: 1, b: [1, 2], c: 'x' }, { a: 1, b: [2], d: true }, ['a', 'b', 'c', 'd'])).toEqual([
      { key: 'b', oldValue: [1, 2], newValue: [2] },
      { key: 'c', oldValue: 'x', newValue: null },
      { key: 'd', oldValue: null, newValue: true },
    ])
  })
})

// Sloučení duplicit s vlastními poli (ADR-205), historie změn hodnot s oprávněním a rozsahem dat, anonymizace při výmazu
// a uchování podle politiky (ADR-207).
describe.skipIf(!DATABASE_URL)('sloučení vlastních polí a historie změn hodnot', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  let pipeline: { id: string; stages: { id: string }[] }

  const req = (method: string, url: string, who: string, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })
  const candidatesFor = async (recordId: string) => {
    await t.deliver()
    return (await req('GET', '/v1/dedupe/candidates?limit=200', 'admin')).json().items.filter((c: { record_id: string }) => c.record_id === recordId)
  }
  const decide = (c: { id: number; version: number }, payload: object) => req('POST', `/v1/dedupe/candidates/${c.id}/decision`, 'admin', payload, `"${c.version}"`)
  const field = async (body: object) => {
    const r = await req('POST', '/v1/settings/custom-fields', 'admin', body)
    expect(r.statusCode, r.body).toBe(201)
    return r.json() as { id: string; version: number }
  }
  const history = (entity: string, id: string, who = 'admin', query = '') => req('GET', `/v1/custom-fields/history/${entity}/${id}${query}`, who)
  const custom = async (table: 'core.accounts' | 'core.contacts' | 'leads.leads' | 'deals.deals', id: string) =>
    (await sql<{ custom: Record<string, unknown> }>`SELECT custom FROM ${sql.raw(table)} WHERE id = ${id}`.execute(t.db)).rows[0]!.custom
  const erase = async (subjectType: 'contact' | 'lead', subjectId: string) => {
    const request = await req('POST', '/v1/privacy/erasure-requests', 'admin', { subject_type: subjectType, subject_id: subjectId, reason_code: 'subject_request' })
    expect(request.statusCode, request.body).toBe(201)
    const r = request.json()
    expect((await req('POST', `/v1/privacy/erasure-requests/${r.id}/decision`, 'admin2', { decision: 'approve' }, `"${r.version}"`)).statusCode).toBe(200)
    await t.deliver()
    expect((await req('GET', `/v1/privacy/erasure-requests/${r.id}`, 'admin')).json().status).toBe('completed')
  }

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    auth.sales = await t.signIn(SALES, ['sales'])
    auth.sales2 = await t.signIn(SALES2, ['sales'])
    auth.bi = await t.signIn(BI, ['bi'])
    auth.admin = await t.signIn(ADMIN, ['admin'])
    auth.admin2 = await t.signIn(ADMIN2, ['admin'])
    pipeline = (
      await req('POST', '/v1/pipelines', 'admin', {
        name: 'Hlavní',
        stages: [
          { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
          { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 20, is_won: true },
          { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 30, is_lost: true },
        ],
      })
    ).json()
    const options = (codes: string[]) => codes.map((code) => ({ code, label: code }))
    await field({ entity: 'account', key: 'obor', type: 'picklist', label: 'Obor', options: options(['it', 'energetika']) })
    await field({ entity: 'account', key: 'poznamka', type: 'text', label: 'Poznámka' })
    await field({ entity: 'account', key: 'web', type: 'text', label: 'Web' })
    await field({ entity: 'contact', key: 'narozeni', type: 'date', label: 'Narození', personal: true })
    await field({ entity: 'contact', key: 'kanal', type: 'text', label: 'Kanál' })
    await field({ entity: 'lead', key: 'pasmo', type: 'text', label: 'Pásmo' })
    await field({ entity: 'deal', key: 'soukromy', type: 'text', label: 'Soukromé', personal: true })
    await field({ entity: 'deal', key: 'priorita', type: 'boolean', label: 'Priorita' })
  })
  afterAll(async () => {
    await t?.close()
  })

  describe('sloučení duplicit (ADR-205)', () => {
    const accountPair = async (survivorCustom: object, mergedCustom: object) => {
      const name = `Firma ${randomUUID().slice(0, 8)}`
      const a = (await req('POST', '/v1/accounts', 'sales', { name, owner_id: SALES, custom: survivorCustom })).json()
      const b = (await req('POST', '/v1/accounts', 'sales', { name, owner_id: SALES, custom: mergedCustom })).json()
      const [c] = await candidatesFor(b.id)
      expect(c).toMatchObject({ candidate_id: a.id })
      return { survivor: a.id as string, merged: b.id as string, candidate: c }
    }

    it('bez volby přeživší doplní jen pole, která nemá, a změny jdou do historie se zdrojem merge', async () => {
      const p = await accountPair({ poznamka: 'Přeživší' }, { obor: 'it', poznamka: 'Sloučený' })
      const r = await decide(p.candidate, { decision: 'accept' })
      expect(r.statusCode, r.body).toBe(200)
      expect(await custom('core.accounts', p.survivor)).toEqual({ poznamka: 'Přeživší', obor: 'it' })
      // Sloučený záznam si hodnoty ponechá (ADR-83 je přesměruje při výmazu).
      expect(await custom('core.accounts', p.merged)).toEqual({ obor: 'it', poznamka: 'Sloučený' })
      const h = (await history('account', p.survivor)).json().items
      expect(h).toEqual([expect.objectContaining({ field_key: 'obor', old_value: null, new_value: 'it', source: 'merge', actor_id: ADMIN, value_restricted: false, anonymized: false })])
    })

    it('volba u jednotlivých polí: hodnota sloučeného, i prázdná, a hodnota přeživšího', async () => {
      const p = await accountPair({ obor: 'it', poznamka: 'Přeživší' }, { obor: 'energetika', web: 'x.cz' })
      const r = await decide(p.candidate, { decision: 'accept', custom_fields: { obor: 'merged', poznamka: 'merged', web: 'survivor' } })
      expect(r.statusCode, r.body).toBe(200)
      expect(await custom('core.accounts', p.survivor)).toEqual({ obor: 'energetika' })
      const h = (await history('account', p.survivor)).json().items.map((x: { field_key: string; old_value: unknown; new_value: unknown }) => [x.field_key, x.old_value, x.new_value]).sort()
      expect(h).toEqual([['obor', 'it', 'energetika'], ['poznamka', 'Přeživší', null]])
    })

    it('neznámé pole, pole bez hodnoty a volba u zamítnutí vrací 422 a nic se nezmění', async () => {
      const p = await accountPair({ obor: 'it' }, {})
      const bad = await decide(p.candidate, { decision: 'accept', custom_fields: { neni: 'merged', web: 'survivor' } })
      expect(bad.statusCode).toBe(422)
      expect(bad.json().errors.map((e: { field: string }) => e.field).sort()).toEqual(['custom_fields.neni', 'custom_fields.web'])
      const reject = await decide(p.candidate, { decision: 'reject', custom_fields: { obor: 'merged' } })
      expect(reject.statusCode).toBe(422)
      expect(reject.json().errors[0].field).toBe('custom_fields')
      expect((await req('GET', `/v1/accounts/${p.merged}`, 'admin')).json().status).toBe('active')
    })

    it('sloučení leadů doplní vlastní pole přeživšího', async () => {
      const a = (await req('POST', '/v1/leads', 'sales', { last_name: 'Leadová', email: 'lead-merge@x.cz', source: 'web', owner_id: SALES })).json().lead
      const b = (await req('POST', '/v1/leads', 'sales', { last_name: 'Leadová', email: 'lead-merge@x.cz', source: 'web', owner_id: SALES, custom: { pasmo: 'B' } })).json().lead
      const [c] = await candidatesFor(b.id)
      expect(c, 'shoda leadů').toBeTruthy()
      expect((await decide(c, { decision: 'accept' })).statusCode).toBe(200)
      expect(await custom('leads.leads', a.id)).toEqual({ pasmo: 'B' })
    })

    it('výmaz sloučeného kontaktu se přesměruje na přeživší a vymaže vlastní pole i historii obou (ADR-83)', async () => {
      const a = (await req('POST', '/v1/contacts', 'sales', { last_name: 'Nová', email: 'merge-erase@x.cz', owner_id: SALES, custom: { kanal: 'web' } })).json()
      const b = (await req('POST', '/v1/contacts', 'sales', { last_name: 'Nová', email: 'merge-erase@x.cz', owner_id: SALES, custom: { narozeni: '1980-01-02' } })).json()
      // Úprava přeživšího před sloučením zapíše historii uživatele.
      expect((await req('PATCH', `/v1/contacts/${a.id}`, 'sales', { custom: { kanal: 'telefon' } }, `"${a.version}"`)).statusCode).toBe(200)
      const [c] = await candidatesFor(b.id)
      expect((await decide(c, { decision: 'accept' })).statusCode).toBe(200)
      expect(await custom('core.contacts', a.id)).toEqual({ kanal: 'telefon', narozeni: '1980-01-02' })
      // Hodnotu osobního údaje v historii vidí jen držitel crm:custom_fields:history_personal.
      const forSales = (await history('contact', a.id, 'sales')).json().items
      expect(forSales.find((x: { field_key: string }) => x.field_key === 'narozeni')).toMatchObject({ value_restricted: true, old_value: null, new_value: null })
      expect(forSales.find((x: { field_key: string }) => x.field_key === 'kanal')).toMatchObject({ value_restricted: false, old_value: 'web', new_value: 'telefon', source: 'user', actor_id: SALES })
      expect((await history('contact', a.id, 'admin')).json().items.find((x: { field_key: string }) => x.field_key === 'narozeni')).toMatchObject({ new_value: '1980-01-02', source: 'merge' })
      await erase('contact', b.id)
      expect(await custom('core.contacts', a.id)).toEqual({})
      expect(await custom('core.contacts', b.id)).toEqual({})
      const after = (await history('contact', a.id, 'admin')).json().items
      expect(after.length).toBe(2)
      expect(after.every((x: { anonymized: boolean; old_value: unknown; new_value: unknown }) => x.anonymized && x.old_value === null && x.new_value === null)).toBe(true)
      expect(contract.validateSchema('CustomFieldHistoryEntry', after[0])).toEqual([])
      const raw = JSON.stringify((await sql`SELECT * FROM platform.custom_value_history WHERE record_id = ${a.id}`.execute(t.db)).rows)
      expect(raw).not.toContain('1980-01-02')
      expect(raw).not.toContain('telefon')
    })
  })

  describe('historie změn hodnot (ADR-207)', () => {
    it('úprava zapíše změněná pole, založení ne, nejnovější první se stránkováním', async () => {
      const a = (await req('POST', '/v1/accounts', 'sales', { name: `Historie ${randomUUID()}`, owner_id: SALES, custom: { obor: 'it' } })).json()
      expect((await history('account', a.id, 'sales')).json().items).toEqual([])
      let version = a.version
      for (const [obor, poznamka] of [['energetika', 'první'], ['energetika', 'druhá'], ['it', null]] as const) {
        const r = await req('PATCH', `/v1/accounts/${a.id}`, 'sales', { custom: { obor, poznamka } }, `"${version}"`)
        expect(r.statusCode, r.body).toBe(200)
        version = r.json().version
      }
      // Úprava beze změny hodnot nic nezapíše.
      expect((await req('PATCH', `/v1/accounts/${a.id}`, 'sales', { custom: { obor: 'it' } }, `"${version}"`)).statusCode).toBe(200)
      const first = await history('account', a.id, 'sales', '?limit=2')
      expect(first.statusCode).toBe(200)
      expect(first.headers['cache-control']).toBe('no-store')
      expect(first.json().items.map((x: { field_key: string; old_value: unknown; new_value: unknown }) => [x.field_key, x.old_value, x.new_value])).toEqual([
        ['poznamka', 'druhá', null],
        ['obor', 'energetika', 'it'],
      ])
      const second = (await history('account', a.id, 'sales', `?limit=10&cursor=${first.json().next_cursor}`)).json()
      expect(second.items.map((x: { field_key: string }) => x.field_key)).toEqual(['poznamka', 'poznamka', 'obor'])
      expect(second.next_cursor).toBeNull()
      expect((await history('account', a.id, 'sales', '?cursor=xx')).statusCode).toBe(422)
    })

    it('rozsah dat a oprávnění: cizí záznam 404, bez oprávnění k historii 403, neexistující 404', async () => {
      const a = (await req('POST', '/v1/accounts', 'sales', { name: `Cizí ${randomUUID()}`, owner_id: SALES })).json()
      expect((await history('account', a.id, 'sales2')).statusCode).toBe(404)
      // Role bi čte firmy, ale historii vlastních polí ve výchozím stavu nemá.
      expect((await history('account', a.id, 'bi')).statusCode).toBe(403)
      expect((await history('account', randomUUID(), 'admin')).statusCode).toBe(404)
      expect((await history('lead', a.id, 'admin')).statusCode).toBe(404)
      // Odmítnutí 403 se audituje (ADR-149).
      const denied = await sql<{ n: string }>`SELECT count(*) AS n FROM platform.audit_events WHERE action = 'permission.denied' AND actor_id = ${BI}`.execute(t.db)
      expect(Number(denied.rows[0]!.n)).toBeGreaterThan(0)
    })

    it('výmaz obchodu anonymizuje historii jen polí s osobním údajem, kontaktu celou', async () => {
      const acc = (await req('POST', '/v1/accounts', 'sales', { name: `Výmaz ${randomUUID()}`, owner_id: SALES })).json()
      const contact = (await req('POST', '/v1/contacts', 'sales', { last_name: 'Subjekt', account_id: acc.id, owner_id: SALES, custom: { kanal: 'web' } })).json()
      const deal = (await req('POST', '/v1/deals', 'sales', { name: 'Obchod', account_id: acc.id, primary_contact_id: contact.id, pipeline_id: pipeline.id, stage_id: pipeline.stages[0]!.id, amount: { amount: '1.00', currency: 'CZK' }, owner_id: SALES })).json()
      const d2 = await req('PATCH', `/v1/deals/${deal.id}`, 'sales', { custom: { soukromy: '+420777111222', priorita: true } }, `"${deal.version}"`)
      expect(d2.statusCode, d2.body).toBe(200)
      expect((await req('PATCH', `/v1/contacts/${contact.id}`, 'sales', { custom: { kanal: 'osobně' } }, `"${contact.version}"`)).statusCode).toBe(200)
      await erase('contact', contact.id)
      const dealHistory = (await history('deal', deal.id, 'admin')).json().items
      expect(dealHistory.find((x: { field_key: string }) => x.field_key === 'soukromy')).toMatchObject({ anonymized: true, new_value: null })
      expect(dealHistory.find((x: { field_key: string }) => x.field_key === 'priorita')).toMatchObject({ anonymized: false, new_value: true })
      expect((await history('contact', contact.id, 'admin')).json().items).toEqual([expect.objectContaining({ field_key: 'kanal', anonymized: true, old_value: null, new_value: null, actor_id: SALES })])
      // Hodnoty historie nejsou v auditu ani v událostech.
      const dump = JSON.stringify([(await sql`SELECT data FROM platform.outbox`.execute(t.db)).rows, (await sql`SELECT changed_fields, reason FROM platform.audit_events`.execute(t.db)).rows])
      expect(dump).not.toContain('+420777111222')
      expect(dump).not.toContain('osobně')
    })

    it('úklid podle politiky custom_value_history_retention_days smaže jen starší záznamy', async () => {
      const a = (await req('POST', '/v1/accounts', 'sales', { name: `Uchování ${randomUUID()}`, owner_id: SALES })).json()
      const r1 = await req('PATCH', `/v1/accounts/${a.id}`, 'sales', { custom: { poznamka: 'stará' } }, `"${a.version}"`)
      await req('PATCH', `/v1/accounts/${a.id}`, 'sales', { custom: { poznamka: 'nová' } }, `"${r1.json().version}"`)
      const [oldest] = (await history('account', a.id, 'sales')).json().items.slice(-1)
      await sql`UPDATE platform.custom_value_history SET changed_at = now() - interval '40 days' WHERE id = ${oldest.id}`.execute(t.db)
      // Výchozích 730 dnů záznam drží, po zkrácení na 30 dnů ho úklid smaže.
      await t.scheduler.run('platform.custom_value_history_retention')
      expect((await history('account', a.id, 'sales')).json().items.length).toBe(2)
      const current = await req('GET', '/v1/settings/policies', 'admin')
      const set = await req('PATCH', '/v1/settings/policies', 'admin', { values: { custom_value_history_retention_days: 30 }, reason: 'test uchování' }, current.headers.etag as string)
      expect(set.statusCode, set.body).toBe(200)
      await t.scheduler.run('platform.custom_value_history_retention')
      const left = (await history('account', a.id, 'sales')).json().items
      expect(left.map((x: { new_value: unknown }) => x.new_value)).toEqual(['nová'])
    })
  })
})
