import { randomBytes, randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, modules, type TestApp } from './helpers.js'
import { createDb, type Db } from '../src/platform/db.js'
import { anonymizationVerified, anonymizeDatabase, AnonymizationError, classificationErrors, pseudonym, sandboxTargetError, textColumns, type AnonymizationSpec } from '../src/platform/anonymize.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const ADMIN = randomUUID()
const specs = modules.map((m) => m.anonymization).filter((s): s is AnonymizationSpec => s !== undefined)
const schemas = [...new Set(modules.map((m) => m.migrations).filter((x): x is string => x !== null))]

describe('pojistka nástroje anonymizace', () => {
  it('spustí se jen nad databází se sandbox v názvu a s potvrzením názvu', () => {
    expect(sandboxTargetError('crm_prod', 'crm_prod')).toMatch(/sandbox/)
    expect(sandboxTargetError('crm_sandbox', undefined)).toMatch(/SANDBOX_DATABASE_CONFIRM/)
    expect(sandboxTargetError('crm_sandbox', 'crm_sandbox')).toBeNull()
  })

  it('náhrada je deterministická podle klíče a s jiným klíčem jiná', () => {
    const a = { key: randomBytes(32) }
    const b = { key: randomBytes(32) }
    expect(pseudonym(a, 'email', 'Jana.Nova@Firma.cz')).toBe(pseudonym(a, 'email', 'jana.nova@firma.cz'))
    expect(pseudonym(a, 'email', 'jana.nova@firma.cz')).not.toBe(pseudonym(b, 'email', 'jana.nova@firma.cz'))
    expect(pseudonym(a, 'email', 'x@firma.cz').split('@')[1]).toBe(pseudonym(a, 'email', 'y@firma.cz').split('@')[1])
    expect(pseudonym(a, 'phone', '+420 601 234 567')).toMatch(/^\+420\d{9}$/)
    expect(pseudonym(a, 'company', 'Novák a syn s.r.o.')).toMatch(/ s\.r\.o\.$/)
    expect(pseudonym(a, 'text', 'Zavolat panu Novákovi').length).toBeLessThanOrEqual('Zavolat panu Novákovi'.length)
  })
})

// Anonymizace kopie databáze pro sandbox (ADR-213).
describe.skipIf(!DATABASE_URL)('anonymizace kopie databáze pro sandbox', () => {
  let t: TestApp
  let owner: Db
  let auth = ''
  const req = (method: string, url: string, payload?: object, ifMatch?: number) =>
    t.app.inject({ method: method as 'POST', url, headers: { authorization: auth, ...(method !== 'GET' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch !== undefined ? { 'if-match': `"${ifMatch}"` } : {}) }, ...(payload ? { payload } : {}) })
  const ok = async (p: ReturnType<typeof req>) => {
    const r = await p
    expect([200, 201], r.body).toContain(r.statusCode)
    return r.json()
  }
  const originals = ['Jaroslava', 'Tajná', 'jaroslava.tajna@example.cz', '+420601234567', 'Novák a syn s.r.o.', 'CZ12345678', 'Rodné číslo v poznámce', 'Lead Leoš', 'Volal Leoš kvůli faktuře', 'Admin Adamec']
  let ids: { account: string; contact: string; lead: string }

  const dump = async () => {
    const cols = await textColumns(owner, schemas)
    const out: string[] = []
    for (const c of cols) {
      const [s, tb, col] = c.split('.') as [string, string, string]
      const r = await sql<{ v: unknown }>`SELECT ${sql.ref(col)}::text AS v FROM ${sql.id(s, tb)}`.execute(owner)
      for (const row of r.rows) if (row.v !== null) out.push(String(row.v))
    }
    return out.join('\n')
  }

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    owner = createDb(t.ownerDatabaseUrl).db
    auth = await t.signIn(ADMIN, ['admin'], { name: 'Admin Adamec', email: 'admin.adamec@example.cz' })
    await ok(req('POST', '/v1/settings/custom-fields', { entity: 'contact', key: 'poznamka', type: 'text', label: 'Poznámka' }))
    await ok(req('POST', '/v1/settings/custom-fields', { entity: 'account', key: 'jednatel', type: 'text', label: 'Jednatel', personal: true }))
    await ok(req('POST', '/v1/settings/custom-fields', { entity: 'account', key: 'segment', type: 'picklist', label: 'Segment', options: [{ code: 'smb', label: 'Malé' }] }))
    const account = await ok(req('POST', '/v1/accounts', { name: 'Novák a syn s.r.o.', dic: 'CZ12345678', owner_id: ADMIN, custom: { jednatel: 'Jaroslava Tajná', segment: 'smb' } }))
    const contact = await ok(req('POST', '/v1/contacts', { first_name: 'Jaroslava', last_name: 'Tajná', email: 'jaroslava.tajna@example.cz', phone: '+420601234567', account_id: account.id, owner_id: ADMIN, custom: { poznamka: 'Rodné číslo v poznámce' } }))
    const updated = await ok(req('PATCH', `/v1/contacts/${contact.id}`, { custom: { poznamka: 'Rodné číslo v poznámce 2' } }, contact.version))
    void updated
    const lead = (await ok(req('POST', '/v1/leads', { first_name: 'Lead', last_name: 'Leoš', email: 'jaroslava.tajna@example.cz', source: 'web', owner_id: ADMIN, disqualification_note: undefined }))).lead
    const pol = await ok(req('GET', '/v1/settings/policies'))
    await ok(req('PATCH', '/v1/settings/policies', { values: { lead_first_response_hours: 12 }, reason: 'Volal Leoš kvůli faktuře' }, pol.version))
    ids = { account: account.id, contact: contact.id, lead: lead.id }
    const text = await dump()
    for (const o of ['Jaroslava', 'jaroslava.tajna@example.cz', 'Volal Leoš kvůli faktuře', 'Rodné číslo v poznámce']) expect(text).toContain(o)
  })
  afterAll(async () => {
    await owner?.destroy()
    await t?.close()
  })

  it('každý textový a JSON sloupec schémat modulů je klasifikovaný jako osobní nebo bezpečný', async () => {
    expect(classificationErrors(specs, await textColumns(owner, [...schemas]))).toEqual([])
  })

  it('selhání ověření vrátí celou transakci a nic se nezmění', async () => {
    // Spoušť vrací e-mail kontaktu, takže po zápisu zůstane původní hodnota jako při chybě obsluhy sloupce.
    await sql`CREATE FUNCTION core.keep_email() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.email := OLD.email; RETURN NEW; END $$`.execute(owner)
    await sql`CREATE TRIGGER keep_email BEFORE UPDATE ON core.contacts FOR EACH ROW EXECUTE FUNCTION core.keep_email()`.execute(owner)
    const err = await anonymizeDatabase(owner, specs).catch((e) => e)
    expect(err).toBeInstanceOf(AnonymizationError)
    expect((err as AnonymizationError).result.violations).toEqual([{ column: 'core.contacts.email', count: 1 }])
    expect(JSON.stringify((err as AnonymizationError).result)).not.toContain('jaroslava')
    await sql`DROP TRIGGER keep_email ON core.contacts`.execute(owner)
    await sql`DROP FUNCTION core.keep_email()`.execute(owner)
    const c = await owner.selectFrom('core.contacts').select(['first_name']).where('id', '=', ids.contact).executeTakeFirstOrThrow()
    expect(c.first_name).toBe('Jaroslava')
    expect(await anonymizationVerified(owner)).toBe(false)
  })

  it('po anonymizaci nikde nezůstane osobní údaj, referenční integrita a tvary dat zůstanou', async () => {
    const counts = async () => Object.fromEntries(await Promise.all(['core.accounts', 'core.contacts', 'leads.leads', 'platform.audit_events', 'platform.users'].map(async (tb) => [tb, Number((await sql<{ n: string }>`SELECT count(*) AS n FROM ${sql.table(tb)}`.execute(owner)).rows[0]!.n)])))
    const before = await counts()
    const key = randomBytes(32)
    const result = await anonymizeDatabase(owner, specs, { key })
    expect(result.violations).toEqual([])
    expect(result.truncated).toEqual(expect.arrayContaining(['platform.outbox', 'platform.inbox', 'platform.idempotency_keys']))
    expect(await anonymizationVerified(owner)).toBe(true)
    const text = await dump()
    for (const o of originals) expect(text.toLowerCase(), o).not.toContain(o.toLowerCase())
    expect(await counts()).toEqual(before)
    const contact = await owner.selectFrom('core.contacts').selectAll().where('id', '=', ids.contact).executeTakeFirstOrThrow()
    const lead = await owner.selectFrom('leads.leads').selectAll().where('id', '=', ids.lead).executeTakeFirstOrThrow()
    const account = await owner.selectFrom('core.accounts').selectAll().where('id', '=', ids.account).executeTakeFirstOrThrow()
    // Odkazy zůstávají, stejný e-mail má stejnou náhradu a hodnota je deterministická podle klíče.
    expect(contact.account_id).toBe(ids.account)
    expect(contact.email).toBe(lead.email)
    expect(contact.email).toBe(pseudonym({ key }, 'email', 'jaroslava.tajna@example.cz'))
    expect(contact.phone).toMatch(/^\+420\d{9}$/)
    expect(account.name).toMatch(/ s\.r\.o\.$/)
    // Vlastní pole: osobní pole firmy nahrazené, pole bez příznaku zůstává, textové pole kontaktu nahrazené.
    const ac = account.custom as Record<string, unknown>
    expect(ac.segment).toBe('smb')
    expect(ac.jednatel).not.toBe('Jaroslava Tajná')
    expect((contact.custom as Record<string, unknown>).poznamka).not.toContain('Rodné')
    // Historie vlastních polí kontaktu nenese původní text.
    const history = await owner.selectFrom('platform.custom_value_history').select(['old_value', 'new_value']).where('record_id', '=', ids.contact).execute()
    expect(history.length).toBeGreaterThan(0)
    expect(JSON.stringify(history)).not.toContain('Rodné')
  })
})
