import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { DEFAULT_LEGAL_ENTITY, MIGRATIONS_DIR, contract, createTestApp, modules, type TestApp } from './helpers.js'
import { migrationOrder } from '../src/platform/modules.js'
import { readMigrations } from '../src/platform/migrate.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const ADMIN = randomUUID()
const SALES = randomUUID()
const OTHER = randomUUID()
const LEGAL = randomUUID()
const czk = (amount: string) => ({ amount, currency: 'CZK' })

// Právní subjekt jako dimenze dat v G0 (ADR-176): jediný výchozí subjekt, legal_entity_id u firem, kontaktů, leadů
// a obchodů a rozsah dat beze změny. Druhý subjekt test zakládá přímo v databázi, protože správa subjektů přibude s G1.
describe.skipIf(!DATABASE_URL)('právní subjekty (ADR-176)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  const SECOND = randomUUID()
  const ARCHIVED = randomUUID()
  let pipeline: { id: string; stages: { id: string; name: string }[] }

  const req = (method: string, url: string, who: string | null, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { ...(who ? { authorization: auth[who]! } : {}), ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    auth.admin = `Bearer ${await t.token(ADMIN, ['admin'])}`
    auth.sales = `Bearer ${await t.token(SALES, ['sales'])}`
    auth.other = `Bearer ${await t.token(OTHER, ['sales'])}`
    auth.legal = `Bearer ${await t.token(LEGAL, ['legal'])}`
    await t.db
      .insertInto('core.legal_entities')
      .values([
        { id: SECOND, name: 'Dceřiná GmbH', country: 'DE', currency: 'EUR', default_locale: 'de-DE', time_zone: 'Europe/Berlin', is_default: false, status: 'active', version: 1 },
        { id: ARCHIVED, name: 'Zrušená Ltd', country: 'GB', currency: 'GBP', default_locale: 'en-GB', time_zone: 'Europe/London', is_default: false, status: 'archived', version: 1 },
      ])
      .execute()
    pipeline = (
      await req('POST', '/v1/pipelines', 'admin', {
        name: 'Subjekty',
        stages: [
          { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
          { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 40, is_won: true },
          { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 50, is_lost: true },
        ],
      })
    ).json()
  })

  afterAll(async () => {
    await t?.close()
  })

  const createdEvent = async (id: string) => (await t.db.selectFrom('platform.outbox').select(['type', 'data']).where('aggregate_id', '=', id).where('type', 'like', '%.created').executeTakeFirstOrThrow()).data as Record<string, unknown>

  it('migrace založí jediný výchozí subjekt Česko, CZK, cs-CZ, Europe/Prague', async () => {
    const res = await req('GET', '/v1/legal-entities', 'sales')
    expect(res.statusCode).toBe(200)
    expect(contract.validateSchema('LegalEntityList', res.json())).toEqual([])
    const items = res.json().items as { id: string; is_default: boolean }[]
    expect(items[0]).toMatchObject({ id: DEFAULT_LEGAL_ENTITY, country: 'CZ', currency: 'CZK', default_locale: 'cs-CZ', time_zone: 'Europe/Prague', is_default: true, status: 'active' })
    expect(items.map((e) => e.id)).toEqual([DEFAULT_LEGAL_ENTITY, SECOND])
    const all = (await req('GET', '/v1/legal-entities?include_archived=true', 'sales')).json().items as { id: string }[]
    expect(all.map((e) => e.id)).toContain(ARCHIVED)
  })

  it('subjekty čte každý přihlášený, i role bez přístupu k firmám, bez tokenu 401', async () => {
    expect((await req('GET', '/v1/legal-entities', 'legal')).statusCode).toBe(200)
    expect((await req('GET', '/v1/legal-entities', null)).statusCode).toBe(401)
    const detail = await req('GET', `/v1/legal-entities/${DEFAULT_LEGAL_ENTITY}`, 'legal')
    expect(detail.statusCode).toBe(200)
    expect(detail.headers.etag).toBe('"1"')
    expect(contract.validateSchema('LegalEntity', detail.json())).toEqual([])
    expect((await req('GET', `/v1/legal-entities/${randomUUID()}`, 'legal')).statusCode).toBe(404)
  })

  it('firma a lead bez zadaného subjektu dostanou výchozí, událost nese legal_entity_id', async () => {
    const account = (await req('POST', '/v1/accounts', 'sales', { name: 'Výchozí s.r.o.', owner_id: SALES })).json()
    expect(account.legal_entity_id).toBe(DEFAULT_LEGAL_ENTITY)
    expect(contract.validateSchema('Account', account)).toEqual([])
    expect(await createdEvent(account.id)).toMatchObject({ legal_entity_id: DEFAULT_LEGAL_ENTITY })
    const lead = (await req('POST', '/v1/leads', 'sales', { last_name: 'Nový', source: 'web', owner_id: SALES })).json().lead
    expect(lead.legal_entity_id).toBe(DEFAULT_LEGAL_ENTITY)
    expect(await createdEvent(lead.id)).toMatchObject({ legal_entity_id: DEFAULT_LEGAL_ENTITY })
  })

  it('kontakt a obchod převezmou subjekt firmy, zadaný subjekt má přednost', async () => {
    const account = (await req('POST', '/v1/accounts', 'sales', { name: 'Berlin GmbH', owner_id: SALES, legal_entity_id: SECOND })).json()
    expect(account.legal_entity_id).toBe(SECOND)
    const contact = (await req('POST', '/v1/contacts', 'sales', { account_id: account.id, last_name: 'Müller', owner_id: SALES })).json()
    expect(contact.legal_entity_id).toBe(SECOND)
    expect(contract.validateSchema('Contact', contact)).toEqual([])
    expect(await createdEvent(contact.id)).toMatchObject({ legal_entity_id: SECOND })
    const loose = (await req('POST', '/v1/contacts', 'sales', { last_name: 'Bez firmy', owner_id: SALES })).json()
    expect(loose.legal_entity_id).toBe(DEFAULT_LEGAL_ENTITY)
    const deal = (await req('POST', '/v1/deals', 'sales', { name: 'Licence DE', account_id: account.id, pipeline_id: pipeline.id, stage_id: pipeline.stages[0]!.id, amount: czk('1000.00'), owner_id: SALES })).json()
    expect(deal.legal_entity_id).toBe(SECOND)
    expect(contract.validateSchema('Deal', deal)).toEqual([])
    expect(await createdEvent(deal.id)).toMatchObject({ legal_entity_id: SECOND })
    const explicit = (await req('POST', '/v1/deals', 'sales', { name: 'Licence CZ', account_id: account.id, pipeline_id: pipeline.id, stage_id: pipeline.stages[0]!.id, amount: czk('1000.00'), owner_id: SALES, legal_entity_id: DEFAULT_LEGAL_ENTITY })).json()
    expect(explicit.legal_entity_id).toBe(DEFAULT_LEGAL_ENTITY)
  })

  it('neexistující nebo archivovaný subjekt vrací 422 u pole legal_entity_id a nic nezaloží', async () => {
    for (const id of [randomUUID(), ARCHIVED]) {
      for (const [url, body] of [
        ['/v1/accounts', { name: 'Chyba', owner_id: SALES }],
        ['/v1/contacts', { last_name: 'Chyba', owner_id: SALES }],
        ['/v1/leads', { last_name: 'Chyba', source: 'web' }],
      ] as const) {
        const res = await req('POST', url, 'sales', { ...body, legal_entity_id: id })
        expect(res.statusCode).toBe(422)
        expect(res.json().errors.map((e: { field: string }) => e.field)).toEqual(['legal_entity_id'])
      }
    }
    const count = await t.db.selectFrom('core.accounts').select(sql<number>`count(*)::int`.as('n')).where('name', '=', 'Chyba').executeTakeFirstOrThrow()
    expect(count.n).toBe(0)
  })

  it('konverze předá subjekt leadu nové firmě, kontaktu i obchodu', async () => {
    const lead = (await req('POST', '/v1/leads', 'sales', { first_name: 'Anna', last_name: 'Schmidt', company_name: 'Hamburg AG', source: 'web', owner_id: SALES, legal_entity_id: SECOND })).json().lead
    expect(lead.legal_entity_id).toBe(SECOND)
    await req('POST', `/v1/leads/${lead.id}/status`, 'sales', { status: 'qualified' }, '"1"')
    const res = await req('POST', `/v1/leads/${lead.id}/convert`, 'sales', { deal_amount: czk('500.00'), pipeline_id: pipeline.id }, '"2"')
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect((await req('GET', `/v1/accounts/${body.account_id}`, 'sales')).json().legal_entity_id).toBe(SECOND)
    expect((await req('GET', `/v1/contacts/${body.contact_id}`, 'sales')).json().legal_entity_id).toBe(SECOND)
    expect((await req('GET', `/v1/deals/${body.deal_id}`, 'sales')).json().legal_entity_id).toBe(SECOND)
  })

  it('G0 rozsah dat po subjektu neomezuje, rozhoduje jen vlastník (ADR-104)', async () => {
    const own = (await req('POST', '/v1/accounts', 'sales', { name: 'Vlastní DE', owner_id: SALES, legal_entity_id: SECOND })).json()
    const foreign = (await req('POST', '/v1/accounts', 'other', { name: 'Cizí CZ', owner_id: OTHER })).json()
    const mine = (await req('GET', '/v1/accounts?limit=200', 'sales')).json().items as { id: string }[]
    expect(mine.map((a) => a.id)).toContain(own.id)
    expect(mine.map((a) => a.id)).not.toContain(foreign.id)
    const all = (await req('GET', '/v1/accounts?limit=200', 'admin')).json().items as { legal_entity_id: string }[]
    expect(new Set(all.map((a) => a.legal_entity_id))).toEqual(new Set([DEFAULT_LEGAL_ENTITY, SECOND]))
  })

  it('subjekt nese každá tabulka s vlastníkem, sloupec je NOT NULL s ověřeným cizím klíčem do jádra, aby G1 přidal jen filtr', async () => {
    const owned = await sql<{ table: string }>`
      SELECT table_schema || '.' || table_name AS table FROM information_schema.columns
      WHERE column_name = 'owner_id' AND table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY 1`.execute(t.db)
    expect(owned.rows.map((r) => r.table)).toEqual(['core.accounts', 'core.contacts', 'deals.deals', 'integrations.clients', 'leads.leads'])
    for (const { table } of owned.rows) {
      const [schema, name] = table.split('.')
      const col = await sql<{ is_nullable: string; column_default: string | null }>`
        SELECT is_nullable, column_default FROM information_schema.columns WHERE table_schema = ${schema} AND table_name = ${name} AND column_name = 'legal_entity_id'`.execute(t.db)
      expect(col.rows, table).toHaveLength(1)
      expect(col.rows[0]!.is_nullable, table).toBe('NO')
      // Výchozí hodnota v databázi je výchozí subjekt kvůli podům staré verze při rolling deploy.
      expect(col.rows[0]!.column_default, table).toContain(DEFAULT_LEGAL_ENTITY)
      const fk = await sql<{ convalidated: boolean; target: string }>`
        SELECT c.convalidated, c.confrelid::regclass::text AS target FROM pg_constraint c
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
        WHERE c.contype = 'f' AND c.conrelid = ${table}::regclass AND a.attname = 'legal_entity_id'`.execute(t.db)
      expect(fk.rows, table).toEqual([{ convalidated: true, target: 'core.legal_entities' }])
    }
  })

  it('výchozí subjekt je jediný a nejde archivovat', async () => {
    await expect(t.db.insertInto('core.legal_entities').values({ id: randomUUID(), name: 'Druhý výchozí', country: 'PL', currency: 'PLN', default_locale: 'pl-PL', time_zone: 'Europe/Warsaw', is_default: true, status: 'active', version: 1 }).execute()).rejects.toMatchObject({ code: '23505' })
    await expect(t.db.updateTable('core.legal_entities').set({ status: 'archived' }).where('id', '=', DEFAULT_LEGAL_ENTITY).execute()).rejects.toMatchObject({ code: '23514' })
  })

  it('cizí klíč subjektu vzniká NOT VALID a ověřuje se v pozdější migraci, takže migrace běží online', () => {
    const files = readMigrations(MIGRATIONS_DIR, migrationOrder(modules))
    const added = files.flatMap((f, i) => [...f.sql.matchAll(/ADD CONSTRAINT (\w+) FOREIGN KEY \(legal_entity_id\)[^;]*/g)].map((m) => ({ name: m[1]!, text: m[0], index: i })))
    expect(added.map((a) => a.name).sort()).toEqual(['accounts_legal_entity_fk', 'contacts_legal_entity_fk', 'deals_legal_entity_fk', 'leads_legal_entity_fk'])
    for (const a of added) {
      expect(a.text, a.name).toMatch(/NOT VALID$/)
      const validated = files.findIndex((f) => f.sql.includes(`VALIDATE CONSTRAINT ${a.name}`))
      expect(validated, a.name).toBeGreaterThan(a.index)
    }
    for (const f of files.filter((f) => /legal_entit/.test(f.name))) {
      expect(f.sql, f.name).toContain("SET LOCAL lock_timeout")
      expect(f.sql, f.name).not.toMatch(/ADD COLUMN legal_entity_id uuid(?! NOT NULL DEFAULT ')/)
    }
  })
})
