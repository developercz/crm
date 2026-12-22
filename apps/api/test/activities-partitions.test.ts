import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { activityIdsFor, activityInfo, partitionGauges, recordSourceActivity, type SourceActivityFields, type SourceActivityInput } from '../src/modules/activities/index.js'
import { buildManagement } from '../src/platform/metrics.js'
import { migrate, readMigrations } from '../src/platform/migrate.js'
import { migrationOrder, type RequestContext } from '../src/platform/modules.js'
import { createTestApp, createTestDatabase, MIGRATIONS_DIR, modules, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const SALES = randomUUID()
const activitiesModule = modules.find((m) => m.id === 'activities')!

// Začátek měsíce v UTC posunutého o n měsíců od aktuálního.
function month(offset: number, day = 1, hour = 0) {
  const d = new Date()
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + offset, day, hour))
}

// Aktivity nad partitionovanou tabulkou (ADR-140, ADR-145): úloha, ukazatele, port pro zdroje, výmaz, sloučení a stránkování.
describe.skipIf(!DATABASE_URL)('aktivity v měsíčních partition', () => {
  let t: TestApp
  let auth: string

  const req = (method: string, url: string, payload?: object) =>
    t.app.inject({ method: method as 'POST', url, headers: { authorization: auth, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}) }, ...(payload ? { payload } : {}) })
  const newContact = async () => (await req('POST', '/v1/contacts', { last_name: 'Klient', owner_id: SALES })).json().id as string
  const newLead = async () => (await req('POST', '/v1/leads', { last_name: 'Zájemce', source: 'web', owner_id: SALES })).json().lead.id as string
  const activity = async (link: Record<string, string>, occurredAt: Date, subject = 'Předmět') => {
    const res = await req('POST', '/v1/activities', { kind: 'call', occurred_at: occurredAt.toISOString(), subject, body_snippet: 'Úryvek', ...link })
    expect(res.statusCode).toBe(201)
    return res.json().id as string
  }
  const partitionOf = async (id: string) =>
    (await sql<{ part: string }>`SELECT tableoid::regclass::text AS part FROM activities.activities WHERE id = ${id}`.execute(t.db)).rows[0]?.part
  const metrics = async () => {
    const management = await buildManagement(t.db, t.metrics, partitionGauges)
    try {
      return (await management.inject({ method: 'GET', url: '/metrics' })).body
    } finally {
      await management.close()
    }
  }
  const source = (externalId: string, extra: Partial<SourceActivityFields> = {}): SourceActivityInput => ({
    kind: 'email',
    occurredAt: month(0, 2),
    subject: 'Zpráva',
    actorId: SALES,
    sourceSystem: 'mail_m365',
    externalId,
    ...extra,
  })
  const integration = () => ({ events: t.events, actor: { type: 'integration' as const, id: null }, correlationId: `test:${randomUUID()}` })

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    auth = `Bearer ${await t.token(SALES, ['sales'])}`
  })
  afterAll(async () => {
    await t?.close()
  })

  it('ukazatele na portu správy mají po migraci hodnotu nula', async () => {
    const body = await metrics()
    expect(body).toContain('# TYPE crm_activities_partitions_missing gauge\ncrm_activities_partitions_missing 0')
    expect(body).toContain('# TYPE crm_activities_default_partition_rows gauge\ncrm_activities_default_partition_rows 0')
  })

  it('úloha přesune řádek z výchozí partition do nové partition jeho měsíce, druhý běh nic nezaloží, souběžný vrátí null', async () => {
    const contact = await newContact()
    const id = await activity({ contact_id: contact }, new Date('2019-05-31T23:30:00Z'))
    expect(await partitionOf(id)).toBe('activities.activities_default')
    expect(await metrics()).toContain('crm_activities_default_partition_rows 1')
    expect(await t.scheduler.run('activities.partitions')).toBe(1)
    expect(await partitionOf(id)).toBe('activities.activities_2019_05')
    expect(await metrics()).toContain('crm_activities_default_partition_rows 0')
    expect(await t.scheduler.run('activities.partitions')).toBe(0)
    // Druhá instance plánovače drží zámek úlohy.
    const holder = await t.db.connection().execute(async (c) => {
      await sql`BEGIN`.execute(c)
      await sql`SELECT pg_advisory_xact_lock(hashtext(${'job:activities.partitions'}))`.execute(c)
      const r = await t.scheduler.run('activities.partitions')
      await sql`ROLLBACK`.execute(c)
      return r
    })
    expect(holder).toBeNull()
  })

  it('port zapíše aktivitu ze zdroje jednou i při souběžném doručení, ruční aktivita klíč nemá', async () => {
    const contact = await newContact()
    let written!: () => void
    const firstWritten = new Promise<void>((r) => (written = r))
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const first = t.db.transaction().execute(async (tx) => {
      const r = await recordSourceActivity(tx, source('souběh-1', { contactId: contact }), integration())
      written()
      await gate
      return r
    })
    await firstWritten
    const second = t.db.transaction().execute((tx) => recordSourceActivity(tx, source('souběh-1', { contactId: contact }), integration()))
    // Druhá transakce čeká na unikátním klíči, dokud první neskončí.
    for (let i = 0; i < 200; i++) {
      const waiting = await sql<{ n: number }>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`.execute(t.db)
      if (waiting.rows[0]!.n > 0) break
      await new Promise((r) => setTimeout(r, 10))
    }
    release()
    const [a, b] = await Promise.all([first, second])
    expect(a.result).toBe('created')
    expect(b).toEqual({ result: 'duplicate', id: (a as { id: string }).id })
    const id = (a as { id: string }).id
    expect((await t.db.selectFrom('activities.activities').select('id').where('external_id', '=', 'souběh-1').execute()).length).toBe(1)
    expect((await t.db.selectFrom('platform.outbox').select('event_id').where('aggregate_id', '=', id).where('type', '=', 'activity.created').execute()).length).toBe(1)
    // Ruční aktivita přes API klíč konektoru nemá.
    const manual = await activity({ contact_id: contact }, month(0, 3))
    expect(await t.db.selectFrom('activities.connector_keys').select('activity_id').where('activity_id', '=', manual).execute()).toEqual([])
    // Import událost vynechá, na zamčený kontakt nic nevznikne.
    const quiet = await t.db.transaction().execute((tx) => recordSourceActivity(tx, source('import-1', { contactId: contact }), { ...integration(), events: null }))
    expect(quiet.result).toBe('created')
    expect((await t.db.selectFrom('platform.outbox').select('event_id').where('aggregate_id', '=', (quiet as { id: string }).id).execute()).length).toBe(0)
    await t.db.updateTable('core.contacts').set({ erasure_pending: true }).where('id', '=', contact).execute()
    try {
      expect(await t.db.transaction().execute((tx) => recordSourceActivity(tx, source('zamceno-1', { contactId: contact }), integration()))).toEqual({ result: 'locked' })
      expect(await t.db.selectFrom('activities.connector_keys').select('activity_id').where('external_id', '=', 'zamceno-1').execute()).toEqual([])
    } finally {
      await t.db.updateTable('core.contacts').set({ erasure_pending: false }).where('id', '=', contact).execute()
    }
  })

  it('výmaz vyprázdní předmět a úryvek aktivit kontaktu a leadu ve dvou partition i ve výchozí, opakování nic nezmění', async () => {
    const contact = await newContact()
    const lead = await newLead()
    const other = await newContact()
    const ids = [
      await activity({ contact_id: contact }, month(0, 5)),
      await activity({ contact_id: contact }, month(1, 5)),
      await activity({ lead_id: lead }, new Date('2018-02-10T10:00:00Z')),
    ]
    const kept = await activity({ contact_id: other }, month(0, 5))
    expect(await partitionOf(ids[2]!)).toBe('activities.activities_default')
    expect((await activityIdsFor(t.db, [contact], [lead])).sort()).toEqual([...ids].sort())
    const scope = { requestId: randomUUID(), subjectType: 'contact' as const, subjectId: contact, records: [], contactIds: [contact], leadIds: [lead], reapplied: false }
    expect(await t.db.transaction().execute((tx) => activitiesModule.erase!(tx, scope))).toEqual({ activities: 3 })
    const rows = await t.db.selectFrom('activities.activities').select(['id', 'subject', 'body_snippet']).where('id', 'in', [...ids, kept]).execute()
    for (const r of rows) {
      if (r.id === kept) expect(r.subject).toBe('Předmět')
      else expect([r.subject, r.body_snippet]).toEqual([null, null])
    }
    expect(await t.db.transaction().execute((tx) => activitiesModule.erase!(tx, scope))).toEqual({ activities: 0 })
    expect(await t.db.transaction().execute((tx) => activitiesModule.erase!(tx, { ...scope, contactIds: [], leadIds: [] }))).toEqual({ activities: 0 })
    // Úklid výchozí partition pro další testy.
    await t.scheduler.run('activities.partitions')
  })

  it('sloučení přepojí aktivity kontaktu ve dvou partition na přeživší', async () => {
    const merged = await newContact()
    const survivor = await newContact()
    const ids = [await activity({ contact_id: merged }, month(0, 6)), await activity({ contact_id: merged }, month(2, 6))]
    expect(new Set(await Promise.all(ids.map(partitionOf))).size).toBe(2)
    await t.db.transaction().execute((tx) => activitiesModule.mergeParticipant!({ db: tx } as unknown as RequestContext, 'contact', merged, survivor))
    const rows = await t.db.selectFrom('activities.activities').select('contact_id').where('id', 'in', ids).execute()
    expect(rows.map((r) => r.contact_id)).toEqual([survivor, survivor])
  })

  it('stránkování po dvou přes hranici měsíce a výchozí partition vrátí všechny řádky ve správném pořadí bez duplicit', async () => {
    const contact = await newContact()
    const tie = month(1, 1)
    const created = [
      await activity({ contact_id: contact }, month(0, 28, 23)),
      await activity({ contact_id: contact }, tie),
      await activity({ contact_id: contact }, tie),
      await activity({ contact_id: contact }, tie),
      await activity({ contact_id: contact }, month(2, 15)),
      await activity({ contact_id: contact }, new Date('2017-07-07T07:07:07.123456Z')),
    ]
    const rows = await t.db.selectFrom('activities.activities').select(['id', 'occurred_at']).where('contact_id', '=', contact).execute()
    const expected = rows
      .sort((a, b) => new Date(b.occurred_at).getTime() - new Date(a.occurred_at).getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
      .map((r) => r.id)
    const seen: string[] = []
    let cursor: string | null = null
    do {
      const res = await req('GET', `/v1/activities?contact_id=${contact}&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
      expect(res.statusCode).toBe(200)
      const body = res.json() as { items: { id: string }[]; next_cursor: string | null }
      seen.push(...body.items.map((i) => i.id))
      cursor = body.next_cursor
    } while (cursor)
    expect(seen).toEqual(expected)
    expect(new Set(seen).size).toBe(created.length)
    await t.scheduler.run('activities.partitions')
  })

  it('activityInfo a getEmailBody najdou aktivitu ve starší partition', async () => {
    const contact = await newContact()
    const written = await t.db.transaction().execute((tx) => recordSourceActivity(tx, source('stara-1', { contactId: contact, occurredAt: new Date('2016-03-03T03:03:03Z') }), integration()))
    if (written.result !== 'created') throw new Error('aktivita nevznikla')
    await t.scheduler.run('activities.partitions')
    expect(await partitionOf(written.id)).toBe('activities.activities_2016_03')
    expect(await activityInfo(t.db, written.id)).toEqual({ actorId: SALES, linkOwnerIds: [SALES], locked: false, anonymized: false })
    await t.db.insertInto('platform.role_permissions').values({ role: 'sales', permissions: ['crm:activities:read', 'crm:mail:body', 'crm:contacts:read', 'crm:contacts:write'], version: 2, changed_by: null, changed_at: new Date() }).execute()
    try {
      // 503 znamená, že aktivita se našla a chybí jen konektor. Nenalezená by vrátila 404.
      expect((await req('GET', `/v1/activities/${written.id}/body`)).statusCode).toBe(503)
      expect((await req('GET', `/v1/activities/${randomUUID()}/body`)).statusCode).toBe(404)
    } finally {
      await t.db.deleteFrom('platform.role_permissions').where('role', '=', 'sales').execute()
    }
  })
})

type Plan = { 'Node Type': string; 'Index Name'?: string; 'Relation Name'?: string; Plans?: Plan[] }
const nodes = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(nodes)]

// Plán dotazu listActivities s filtrem kontaktu nad daty ve více partition (ADR-140, ADR-125).
describe.skipIf(!DATABASE_URL)('plán dotazu aktivit nad partition', () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>
  let client: pg.Client
  const contact = randomUUID()

  beforeAll(async () => {
    database = await createTestDatabase(DATABASE_URL!)
    await migrate(database.url, readMigrations(MIGRATIONS_DIR, migrationOrder(modules)), 'test')
    client = new pg.Client({ connectionString: database.url })
    await client.connect()
    await client.query(`SELECT activities.ensure_partitions((date_trunc('month', now() AT TIME ZONE 'UTC') - interval '11 months')::date, date_trunc('month', now() AT TIME ZONE 'UTC')::date)`)
    await client.query(
      `INSERT INTO activities.activities (id, kind, occurred_at, contact_id, actor_id, source_system)
       SELECT gen_random_uuid(), 'call', now() - (i % 330) * interval '1 day' - i * interval '1 second',
         CASE WHEN i % 10 = 0 THEN $1::uuid ELSE gen_random_uuid() END, gen_random_uuid(), 'crm'
       FROM generate_series(1, 30000) i`,
      [contact],
    )
    await client.query('ANALYZE activities.activities')
  }, 120000)
  afterAll(async () => {
    await client?.end()
    await database?.dispose()
  })

  it('první i další stránka jdou indexovými průchody partition bez řazení celé množiny', async () => {
    for (const [text, params] of [
      [`SELECT * FROM activities.activities WHERE contact_id = $1 ORDER BY occurred_at DESC, id DESC LIMIT 51`, [contact]],
      [
        `SELECT * FROM activities.activities WHERE contact_id = $1 AND (occurred_at < $2 OR (occurred_at = $2 AND id < $3)) ORDER BY occurred_at DESC, id DESC LIMIT 51`,
        [contact, new Date(Date.now() - 100 * 86400000).toISOString(), randomUUID()],
      ],
    ] as const) {
      const filled = (await client.query(`SELECT DISTINCT tableoid::regclass::text AS part FROM activities.activities`)).rows.map((r) => (r.part as string).replace('activities.', ''))
      const res = await client.query(`EXPLAIN (FORMAT JSON) ${text}`, params as unknown as unknown[])
      const plan = nodes(res.rows[0]['QUERY PLAN'][0].Plan)
      const described = plan.map((n) => `${n['Node Type']} ${n['Index Name'] ?? n['Relation Name'] ?? ''}`).join(', ')
      const scans = plan.filter((n) => /Index/.test(n['Node Type']))
      expect(scans.length, described).toBeGreaterThan(1)
      for (const s of scans) expect(s['Index Name'], described).toMatch(/^activities_(\d{4}_\d{2}|default)_contact_id_occurred_at_id_idx$/)
      // Partition se seřadí sloučením indexových průchodů, celá množina se neřadí.
      expect(plan.some((n) => n['Node Type'] === 'Merge Append'), described).toBe(true)
      expect(plan.some((n) => n['Node Type'] === 'Sort'), described).toBe(false)
      // Sekvenční průchod je přijatelný jen u prázdných partition (budoucí měsíce, výchozí).
      for (const n of plan.filter((x) => x['Node Type'] === 'Seq Scan')) expect(filled, described).not.toContain(n['Relation Name'])
    }
  })
})
