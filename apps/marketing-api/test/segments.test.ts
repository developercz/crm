import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { sql } from 'kysely'
import { checkCondition, evaluate, operatorsFor, personalValueFilters, type Condition } from '@crm/conditions'
import { querySql, type SegmentFieldDef } from '../src/platform/segment-sql.js'
import { createTestEnv, OTHER_TENANT, TENANT, type TestEnv } from './helpers.js'

// Segmenty (ADR-282, ADR-284): pole odběratele od modulů, které data vlastní, účel atributů, statická kontrola s cestami
// chyb, osobní údaje jen jako prázdné nebo vyplněné, překlad do SQL s hodnotami jako parametry, test vlastností shody
// SQL s vyhodnocením v paměti, náhled počtu, politiky a izolace tenantů.

function rng(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1))
  const pick = <T,>(xs: readonly T[]): T => xs[int(0, xs.length - 1)]!
  return { next, int, pick }
}
type R = ReturnType<typeof rng>

const TEXTS = ['Brno', 'brno', 'Praha', 'Čeněk', 'čeněk', 'ŘEŽ', 'řež', 'O\'Brien\'; DROP TABLE audience.subscribers; --', '%_', 'Ostrava']
const INTERESTS = ['golf', 'tenis', 'jachting', 'šachy']
const NUMBERS = [0, -1, 1.5, 2, 10, 100.25, 99999.5]
const DATES = ['2026-12-01', '2026-12-24', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-15']
const TIMES = ['2026-12-01T08:00:00.000Z', '2026-12-30T23:30:00.000Z', '2026-12-31T10:15:00.123Z', '2027-01-02T00:00:00.000Z']

describe('segmenty', () => {
  let env: TestEnv
  let api: FastifyInstance
  const auth = async (roles = ['marketer'], sub?: string) => ({ authorization: `Bearer ${await env.token({ roles, ...(sub ? { sub } : {}) })}` })
  let purposeId = ''

  // Mapování polí CRM s účely přímo v tabulce, atributy se zdrojem crm a hodnoty odběratelů (ADR-266).
  const mapping = (key: string, type: string, purposes: string[], personal = false, crmType = 'contact') =>
    env.tx(async (tx) => {
      await tx.insertInto('crm_connector.field_mappings').values({ tenant_id: TENANT, crm_type: crmType, crm_field: `custom.${key}`, crm_field_type: 'string', attribute_key: key, attribute_type: type, currency: null, label: `Atribut ${key}`, purposes, personal, created_by: null, updated_by: null }).execute()
      await tx.insertInto('audience.attributes').values({ tenant_id: TENANT, key, type, source: 'crm' }).onConflict((oc) => oc.columns(['tenant_id', 'key']).doNothing()).execute()
    })

  beforeAll(async () => {
    env = await createTestEnv()
    api = await env.app('api')
    purposeId = await env.tx(async (tx) => {
      const p = await tx.insertInto('consent.purposes').values({ tenant_id: TENANT, key: 'newsletter', type: 'marketing', legal_basis: 'consent' }).returning('id').executeTakeFirstOrThrow()
      await tx.insertInto('consent.purpose_versions').values({ tenant_id: TENANT, purpose_id: p.id, version: 1, texts: JSON.stringify({ 'cs-CZ': { label: 'Newsletter', description: 'Novinky' } }), created_by: null }).execute()
      return p.id
    })
    await mapping('mesto', 'string', ['segmentation', 'personalization'])
    await mapping('obrat', 'number', ['segmentation'])
    await mapping('vip', 'boolean', ['segmentation'])
    await mapping('narozeniny', 'date', ['segmentation'])
    await mapping('posledni_nakup', 'datetime', ['segmentation'])
    await mapping('zajmy', 'string_list', ['segmentation'])
    await mapping('jmeno', 'string', ['segmentation', 'personalization'], true)
    await mapping('osloveni', 'string', ['personalization'])
  })
  afterAll(() => env.dispose())

  const fieldsOf = async (): Promise<SegmentFieldDef[]> => env.tx((tx) => env.registry.ports.segments.fields(tx, 'cs-CZ'))

  it('pole segmentu: údaje odběratele, atributy jen s účelem segmentace, souhlasy, potlačení, zapojení a skóre (ADR-315)', async () => {
    const r = await api.inject({ method: 'GET', url: '/v1/segment-fields', headers: await auth(['analyst']) })
    expect(r.statusCode).toBe(200)
    const keys = r.json().items.map((f: { key: string }) => f.key)
    expect(keys).toEqual(['locale', 'source', 'created_at', 'confirmed_at', 'crm_contact_linked', 'crm_lead_linked', 'attr.jmeno', 'attr.mesto', 'attr.narozeniny', 'attr.obrat', 'attr.posledni_nakup', 'attr.vip', 'attr.zajmy', 'consent.newsletter', 'suppressed', 'clicks_30d', 'last_click_at', 'last_open_at', 'score', 'score_handover', 'crm_won_at', 'campaigns_received_30d', 'last_campaign_sent_at'])
    // Atribut jen s účelem personalizace do segmentu nepatří (ADR-266 bod 3).
    expect(keys).not.toContain('attr.osloveni')
    expect(r.json().items.find((f: { key: string }) => f.key === 'attr.jmeno')).toEqual({ key: 'attr.jmeno', type: 'string', group: 'attribute', label: 'Atribut jmeno', personal: true })
    expect(r.json().items.find((f: { key: string }) => f.key === 'consent.newsletter')).toEqual({ key: 'consent.newsletter', type: 'enum', values: ['none', 'pending', 'granted', 'withdrawn', 'objected'], group: 'consent', label: 'Newsletter', personal: false })
    expect(r.json().items.find((f: { key: string }) => f.key === 'attr.zajmy')).toMatchObject({ type: 'multi_enum' })
    expect(r.json().limits).toEqual({ max_nodes: 50, max_depth: 6, max_list: 100 })
  })

  it('statická kontrola vrací 422 s cestou, osobní údaj jen jako prázdný nebo vyplněný a atribut bez účelu je neznámé pole', async () => {
    const post = async (condition: unknown) => api.inject({ method: 'POST', url: '/v1/segments', headers: await auth(), payload: { name: 'Test', condition } })
    const fields = (r: { json(): { errors: { field: string; message: string }[] } }) => r.json().errors
    expect(fields(await post({ all: [{ field: 'attr.osloveni', op: 'eq', value: 'pane' }] }))).toEqual([{ field: 'condition.all.0.field', message: 'Pole attr.osloveni neexistuje nebo nemá účel, pro který ho podmínka používá.' }])
    expect(fields(await post({ field: 'attr.jmeno', op: 'eq', value: 'Jana' }))).toEqual([{ field: 'condition.op', message: 'Pole attr.jmeno je osobní údaj. Podmínka se může ptát jen, zda je vyplněné nebo prázdné.' }])
    expect((await post({ field: 'attr.jmeno', op: 'is_not_empty' })).statusCode).toBe(201)
    expect(fields(await post({ any: [{ field: 'attr.obrat', op: 'gt', value: 'mnoho' }, { field: 'locale', op: 'is_empty' }] }))).toEqual([{ field: 'condition.any.0.value', message: 'Hodnota neodpovídá typu pole.' }])
    // Operátor changed segment nemá, schéma kontraktu ho nepřijme.
    const changed = await post({ field: 'locale', op: 'changed' })
    expect(changed.statusCode).toBe(422)
    expect(fields(await post({ field: 'consent.newsletter', op: 'eq', value: 'souhlas' }))).toEqual([{ field: 'condition.value', message: expect.stringMatching(/^Hodnota musí být jedna z: none, pending, granted, withdrawn\sa\sobjected\.$/) }])
    // Pole s neplatným tvarem klíče zastaví už schéma kontraktu, do SQL se nedostane nikdy.
    expect((await post({ field: "locale') OR 1=1 --", op: 'eq', value: 'x' })).statusCode).toBe(422)
  })

  it('založení, úprava s If-Match, archivace, strop aktivních segmentů a audit bez podmínky', async () => {
    const c = await api.inject({ method: 'POST', url: '/v1/segments', headers: await auth(), payload: { name: ' Brno ', description: 'Odběratelé z Brna', condition: { field: 'attr.mesto', op: 'eq', value: 'Brno' } } })
    expect(c.statusCode).toBe(201)
    expect(c.json()).toMatchObject({ name: 'Brno', status: 'active', version: 1 })
    const id = c.json().id
    expect((await api.inject({ method: 'PATCH', url: `/v1/segments/${id}`, headers: { ...(await auth()), 'if-match': '"7"' }, payload: { name: 'X' } })).statusCode).toBe(412)
    const u = await api.inject({ method: 'PATCH', url: `/v1/segments/${id}`, headers: { ...(await auth()), 'if-match': '"1"' }, payload: { condition: { field: 'attr.mesto', op: 'in', value: ['Brno', 'Praha'] } } })
    expect(u.statusCode).toBe(200)
    expect(u.headers.etag).toBe('"2"')
    expect((await api.inject({ method: 'PATCH', url: `/v1/segments/${id}`, headers: await auth(['analyst']), payload: { name: 'Y' } })).statusCode).toBe(403)
    const a = await api.inject({ method: 'PATCH', url: `/v1/segments/${id}`, headers: { ...(await auth()), 'if-match': '"2"' }, payload: { status: 'archived' } })
    expect(a.json().status).toBe('archived')
    expect((await api.inject({ method: 'GET', url: '/v1/segments?status=archived', headers: await auth(['analyst']) })).json().items.map((s: { id: string }) => s.id)).toContain(id)
    // Strop aktivních segmentů je politika.
    await env.tx((tx) => tx.insertInto('settings.policies').values({ tenant_id: TENANT, key: 'segments_max_active', value: JSON.stringify(10), changed_by: null, changed_at: new Date() }).execute())
    const active = (await api.inject({ method: 'GET', url: '/v1/segments?status=active', headers: await auth() })).json().items.length
    for (let i = active; i < 10; i++) expect((await api.inject({ method: 'POST', url: '/v1/segments', headers: await auth(), payload: { name: `S${i}`, condition: { field: 'suppressed', op: 'eq', value: false } } })).statusCode).toBe(201)
    const over = await api.inject({ method: 'POST', url: '/v1/segments', headers: await auth(), payload: { name: 'Navíc', condition: { field: 'suppressed', op: 'eq', value: false } } })
    expect(over.statusCode).toBe(409)
    expect((await api.inject({ method: 'PATCH', url: `/v1/segments/${id}`, headers: { ...(await auth()), 'if-match': '"3"' }, payload: { status: 'active' } })).statusCode).toBe(409)
    await env.tx((tx) => tx.deleteFrom('settings.policies').where('key', '=', 'segments_max_active').execute())
    const audit = await env.tx((tx) => tx.selectFrom('audit.log').select(['action', 'changed_fields']).where('entity_id', '=', id).orderBy('created_at').execute())
    expect(audit.map((x) => x.action)).toEqual(['segments.created', 'segments.updated', 'segments.archived'])
    expect(JSON.stringify(audit)).not.toContain('Brno')
  })

  describe('vyhodnocení nad databází', () => {
    const subs: string[] = []
    beforeAll(async () => {
      const r = rng(4242)
      const attrIds = await env.tx(async (tx) => new Map((await tx.selectFrom('audience.attributes').select(['id', 'key']).execute()).map((a) => [a.key, a.id])))
      await env.tx(async (tx) => {
        const campaign = await tx.insertInto('campaigns.campaigns').values({ tenant_id: TENANT, name: 'Stará', status: 'sent', template_id: randomUUID(), template_version: 1, segment_id: randomUUID(), purpose_key: 'newsletter', scheduled_at: new Date(), scheduled_local: null, time_zone: null, snapshot_at: new Date(), completed_at: new Date(), cancelled_at: null, failure_code: null, created_by: null, updated_by: null }).returning('id').executeTakeFirstOrThrow()
        for (let i = 0; i < 70; i++) {
          const hash = Buffer.alloc(32)
          hash.writeUInt32BE(i + 1000)
          const s = await tx
            .insertInto('audience.subscribers')
            .values({ tenant_id: TENANT, email: `o${i}@example.com`, email_hash: hash, first_name: null, last_name: null, locale: r.pick(['cs-CZ', 'en-GB', 'de-DE']), source: r.pick(['form', 'crm', 'api']), crm_contact_id: r.next() < 0.4 ? randomUUID() : null, crm_lead_id: r.next() < 0.3 ? randomUUID() : null, confirmed_at: r.next() < 0.6 ? new Date(r.pick(TIMES)) : null, erased_at: null })
            .returning('id')
            .executeTakeFirstOrThrow()
          subs.push(s.id)
          const crmId = randomUUID()
          const put = async (key: string, value: unknown, crmType = 'contact') => tx.insertInto('audience.subscriber_attributes').values({ tenant_id: TENANT, subscriber_id: s.id, attribute_id: attrIds.get(key)!, crm_type: crmType, crm_id: crmId, value: JSON.stringify(value), updated_at: new Date() }).execute()
          if (r.next() < 0.8) await put('mesto', r.pick(TEXTS))
          // Hodnota z kontaktu má přednost před hodnotou z leadu.
          if (r.next() < 0.3) await put('mesto', r.pick(TEXTS), 'lead')
          if (r.next() < 0.8) await put('obrat', r.pick(NUMBERS))
          if (r.next() < 0.8) await put('vip', r.next() < 0.5)
          if (r.next() < 0.8) await put('narozeniny', r.pick(DATES))
          if (r.next() < 0.8) await put('posledni_nakup', r.pick(TIMES))
          if (r.next() < 0.8) await put('zajmy', INTERESTS.filter(() => r.next() < 0.4))
          if (r.next() < 0.5) await put('jmeno', 'Jana')
          if (r.next() < 0.7) await tx.insertInto('consent.states').values({ tenant_id: TENANT, subscriber_id: s.id, purpose_id: purposeId, state: r.pick(['pending', 'granted', 'granted', 'withdrawn', 'objected']), purpose_version: 1, changed_at: new Date() }).execute()
          if (r.next() < 0.15) await tx.insertInto('delivery.suppressions').values({ tenant_id: TENANT, email_hash: hash, reason: 'manual', created_by: null, removed_at: null, removed_by: null }).execute()
          if (r.next() < 0.1) await tx.insertInto('audience.erasure_locks').values({ tenant_id: TENANT, subscriber_id: s.id, request_id: randomUUID(), acquired_at: new Date() }).execute()
          if (r.next() < 0.3) await tx.insertInto('campaigns.recipients').values({ tenant_id: TENANT, campaign_id: campaign.id, subscriber_id: s.id, status: 'sent', skip_reason: null, failure_code: null, provider_message_id: null, sent_at: new Date(Date.now() - r.int(0, 60) * 86_400_000) }).execute()
          // Události měření (ADR-297): lidské i strojové otevření a kliky v různém stáří, pole počítají jen lidské.
          if (r.next() < 0.5) {
            const messageId = randomUUID()
            await tx.insertInto('tracking.messages').values({ tenant_id: TENANT, message_id: messageId, subscriber_id: s.id, kind: 'campaigns.message', ref_id: campaign.id, composed_at: new Date(Date.now() - 70 * 86_400_000), summarized_at: null }).execute()
            for (let k = r.int(0, 4); k > 0; k--) {
              const type = r.pick(['open', 'click'] as const)
              const classification = type === 'open' ? r.pick(['human', 'machine']) : r.pick(['human', 'suspected_bot'])
              await tx.insertInto('tracking.events').values({ tenant_id: TENANT, message_id: messageId, subscriber_id: s.id, type, link_idx: type === 'click' ? 1 : null, classification, signals: [], occurred_at: new Date(Date.now() - r.int(0, 60) * 86_400_000 - r.int(0, 86_399) * 1000) }).execute()
            }
          }
        }
        // Vymazaný odběratel se nepočítá nikdy.
        await tx.insertInto('audience.subscribers').values({ tenant_id: TENANT, email: null, email_hash: null, first_name: null, last_name: null, locale: 'cs-CZ', source: 'form', status: 'erased', crm_contact_id: null, crm_lead_id: null, confirmed_at: null, erased_at: new Date() }).execute()
      })
      // Odběratel jiného tenanta, který splňuje všechno.
      await env.tx(async (tx) => {
        await tx.insertInto('audience.subscribers').values({ tenant_id: OTHER_TENANT, email: 'jiny@example.com', email_hash: Buffer.alloc(32, 9), first_name: null, last_name: null, locale: 'cs-CZ', source: 'form', crm_contact_id: null, crm_lead_id: null, confirmed_at: null, erased_at: null }).execute()
      }, OTHER_TENANT)
    })

    const sqlIds = (condition: Condition) => env.tx(async (tx) => new Set(await env.registry.ports.segments.matchingIds(tx, condition)))
    const memoryIds = (condition: Condition) =>
      env.tx(async (tx) => {
        const keys = (await tx.selectFrom('audience.subscribers').select(['id', 'email_hash']).where('status', '=', 'active').execute()).map((x) => ({ id: x.id, emailHash: x.email_hash }))
        const { fields, values } = await env.registry.ports.segments.values(tx, keys, 'cs-CZ')
        const today = await env.registry.ports.segments.today(tx)
        return new Set(keys.filter((k) => evaluate(condition, fields, values.get(k.id) ?? {}, null, { today })).map((k) => k.id))
      })

    function value(r: R, f: SegmentFieldDef): unknown {
      switch (f.type) {
        case 'string':
          return f.key === 'locale' ? r.pick(['cs-CZ', 'en-GB', 'de-DE', 'cs', 'en']) : r.pick(TEXTS.concat(['br', 'če', 'ŘE']))
        case 'enum':
          return r.pick(f.values!)
        case 'boolean':
          return r.next() < 0.5
        case 'number':
          return r.pick([...NUMBERS.map(String), '1.50', '-0.5', 2, 0])
        case 'date':
          return r.next() < 0.3 ? { today_offset_days: r.int(-40, 20) } : r.pick(DATES)
        case 'datetime':
          return r.pick([...TIMES, '2026-12-31T11:15:00.123+01:00', new Date(Date.now() - 86_400_000).toISOString()])
        case 'multi_enum':
          return r.pick(INTERESTS)
        default:
          return null
      }
    }

    function predicate(r: R, fields: SegmentFieldDef[]): Condition {
      const f = r.pick(fields)
      const ops = f.personal ? (['is_empty', 'is_not_empty'] as const) : operatorsFor(f.type, { previous: false })
      const op = r.pick(ops)
      if (op === 'is_empty' || op === 'is_not_empty') return { field: f.key, op }
      if (op === 'in' || op === 'not_in') return { field: f.key, op, value: Array.from({ length: r.int(1, 3) }, () => value(r, f)) }
      if (op === 'between') {
        const p: Condition = { field: f.key, op, value: [value(r, f), value(r, f)] }
        return checkCondition(p, fields, undefined, 'condition', { previous: false }).length ? { field: f.key, op, value: [(p.value as unknown[])[1], (p.value as unknown[])[0]] } : p
      }
      return { field: f.key, op, value: value(r, f) }
    }
    function condition(r: R, fields: SegmentFieldDef[], depth: number): Condition {
      const k = depth > 2 ? 0 : r.int(0, 3)
      if (k === 1) return { all: Array.from({ length: r.int(1, 3) }, () => condition(r, fields, depth + 1)) }
      if (k === 2) return { any: Array.from({ length: r.int(1, 3) }, () => condition(r, fields, depth + 1)) }
      if (k === 3) return { not: condition(r, fields, depth + 1) }
      return predicate(r, fields)
    }

    it('test vlastností: SQL vrací stejné odběratele jako vyhodnocení v paměti', async () => {
      const fields = await fieldsOf()
      const seed = Number(process.env.SEGMENTS_SEED ?? 31122026)
      const r = rng(seed)
      let nonTrivial = 0
      for (let i = 0; i < 250; i++) {
        const c = condition(r, fields, 0)
        const errors = [...checkCondition(c, fields, undefined, 'condition', { previous: false }), ...personalValueFilters(c, fields)]
        if (errors.length) {
          // Pevné meze rozsahu s nesrovnatelnými hodnotami generátor občas vytvoří, ty kontrola správně odmítne.
          expect(errors.every((e) => e.code === 'value_range_order'), JSON.stringify({ c, errors })).toBe(true)
          continue
        }
        const [a, b] = await Promise.all([sqlIds(c), memoryIds(c)])
        expect([...a].sort(), `semínko ${seed}, podmínka ${JSON.stringify(c)}`).toEqual([...b].sort())
        if (a.size > 0 && a.size < subs.length) nonTrivial++
      }
      // Test má smysl, jen když podmínky rozdělují odběratele.
      expect(nonTrivial).toBeGreaterThan(80)
    }, 120_000)

    it('hodnoty jdou do SQL jen jako parametry: hodnota s uvozovkami a SQL najde přesně svého odběratele', async () => {
      const evil = TEXTS[7]!
      const c: Condition = { field: 'attr.mesto', op: 'eq', value: evil }
      const ids = await sqlIds(c)
      expect([...ids].sort()).toEqual([...(await memoryIds(c))].sort())
      expect(ids.size).toBeGreaterThan(0)
      expect(await sqlIds({ field: 'attr.mesto', op: 'contains', value: '%_' })).toEqual(await memoryIds({ field: 'attr.mesto', op: 'contains', value: '%_' }))
      const count = await env.tx(async (tx) => (await sql<{ n: number }>`SELECT count(*)::int AS n FROM audience.subscribers`.execute(tx)).rows[0]!.n)
      expect(count).toBe(71)
      // Text dotazu hodnotu nenese, je jen v parametrech.
      const compiled = await env.tx(async (tx) => {
        const where = querySql({ kind: 'compare', field: 'x', type: 'string', op: 'eq', value: evil }, () => sql`to_jsonb('a'::text)`)
        return { sql: where.compile(tx).sql, params: where.compile(tx).parameters }
      })
      expect(compiled.sql).not.toContain('DROP')
      expect(compiled.params).toContain(evil)
    })

    it('náhled počtu: jen počty, s účelem příjemci kampaně a důvody vynechání, bez vymazaných a cizího tenanta', async () => {
      const r = await api.inject({ method: 'POST', url: '/v1/segment-previews', headers: await auth(['analyst']), payload: { condition: { field: 'locale', op: 'starts_with', value: 'cs' } } })
      expect(r.statusCode).toBe(200)
      const expected = (await memoryIds({ field: 'locale', op: 'starts_with', value: 'cs' })).size
      expect(r.json()).toMatchObject({ matching: expected, eligible: null, excluded: null })
      const p = await api.inject({ method: 'POST', url: '/v1/segment-previews', headers: await auth(['analyst']), payload: { condition: { field: 'locale', op: 'starts_with', value: 'cs' }, purpose_key: 'newsletter' } })
      const body = p.json()
      const eligible = await env.tx(async (tx) =>
        (await sql<{ n: number }>`SELECT count(*)::int AS n FROM audience.subscribers s JOIN consent.states c ON c.subscriber_id = s.id AND c.state = 'granted'
          WHERE s.status = 'active' AND s.locale LIKE 'cs%' AND NOT EXISTS (SELECT 1 FROM delivery.suppressions d WHERE d.email_hash = s.email_hash AND d.removed_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM audience.erasure_locks l WHERE l.subscriber_id = s.id)`.execute(tx)).rows[0]!.n,
      )
      expect(body.eligible).toBe(eligible)
      expect(body.matching).toBe(body.eligible + body.excluded.no_consent + body.excluded.suppressed + body.excluded.locked)
      expect(JSON.stringify(body)).not.toMatch(/@example\.com/)
      expect((await api.inject({ method: 'POST', url: '/v1/segment-previews', headers: await auth(['analyst']), payload: { condition: { field: 'locale', op: 'is_not_empty' }, purpose_key: 'neznamy' } })).statusCode).toBe(422)
    })

    it('náhled má strop na uživatele za hodinu a strop času dotazu', async () => {
      await env.tx((tx) => tx.insertInto('settings.policies').values({ tenant_id: TENANT, key: 'segment_previews_per_user_per_hour', value: JSON.stringify(10), changed_by: null, changed_at: new Date() }).execute())
      const who = await auth(['analyst'], '0b000000-0000-4000-8000-0000000000aa')
      const codes: number[] = []
      for (let i = 0; i < 11; i++) codes.push((await api.inject({ method: 'POST', url: '/v1/segment-previews', headers: who, payload: { condition: { field: 'suppressed', op: 'eq', value: true } } })).statusCode)
      expect(codes.slice(0, 10).every((c) => c === 200)).toBe(true)
      expect(codes[10]).toBe(429)
      await env.tx((tx) => tx.deleteFrom('settings.policies').where('key', '=', 'segment_previews_per_user_per_hour').execute())
      // Strop času dotazu: zrušený dotaz je 503 s Retry-After, ne chyba serveru. Zámek tabulky v jiném spojení drží
      // dotaz náhledu déle než strop.
      await env.tx((tx) => tx.insertInto('settings.policies').values({ tenant_id: TENANT, key: 'segment_statement_timeout_ms', value: JSON.stringify(1000), changed_by: null, changed_at: new Date() }).execute())
      await env.admin.query('BEGIN')
      await env.admin.query('LOCK TABLE audience.subscribers IN ACCESS EXCLUSIVE MODE')
      try {
        const slow = await api.inject({ method: 'POST', url: '/v1/segment-previews', headers: await auth(['analyst']), payload: { condition: { field: 'suppressed', op: 'eq', value: true } } })
        expect(slow.statusCode).toBe(503)
        expect(slow.headers['retry-after']).toBe('30')
        expect(slow.json().detail).toBe('Výpočet počtu trval příliš dlouho. Zjednodušte podmínku nebo to zkuste později.')
      } finally {
        await env.admin.query('ROLLBACK')
      }
      await env.tx((tx) => tx.deleteFrom('settings.policies').where('key', '=', 'segment_statement_timeout_ms').execute())
    })

    it('izolace tenantů: druhý tenant segment ani odběratele nevidí', async () => {
      const own = await env.tx((tx) => tx.selectFrom('segments.segments').select('id').execute())
      expect(own.length).toBeGreaterThan(0)
      expect(await env.tx((tx) => tx.selectFrom('segments.segments').select('id').execute(), OTHER_TENANT)).toEqual([])
      const other = await env.tx((tx) => env.registry.ports.segments.matchingIds(tx, { field: 'locale', op: 'is_not_empty' }), OTHER_TENANT)
      expect(other).toHaveLength(1)
    })
  })
})
