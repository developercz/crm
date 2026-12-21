import { createHash, randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, createTestBucket, journalConfig, JOURNAL_SCHEMA, modules, putRawObject, testBucket, testJournalReader, TEST_LEGACY_BUCKET, type TestApp } from './helpers.js'
import {
  journalKey,
  journalValidator,
  JournalConflictError,
  migrateLegacyJournal,
  readJournal,
  reapplyErasures,
  checkCompleted,
  serializeJournalEntry,
  verifyJournal,
  writeJournalEntry,
  type ErasureJournalEntry,
  type ErasureJournalWriter,
  type LegacyErasureJournal,
} from '../src/platform/erasure.js'
import { loadConfig, loadErasureToolConfig } from '../src/platform/config.js'
import { completedJournalEntries, recordJournalCheck } from '../src/modules/privacy/index.js'
import { legacyErasureJournal, s3ErasureJournalReader, s3ErasureJournalWriter } from '../src/platform/storage.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const S3 = process.env.TEST_S3_ENDPOINT
const validate = journalValidator(JOURNAL_SCHEMA)
const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

const entry = (over: Partial<ErasureJournalEntry> = {}): ErasureJournalEntry => {
  const subject = randomUUID()
  return { request_id: randomUUID(), subject_type: 'contact', subject_id: subject, records: [{ record_type: 'contact', record_id: subject }], completed_at: '2026-12-14T09:30:00.000Z', ...over }
}

// Úložiště v paměti: zapisovač s kontrolním součtem jako S3 a čtenář nad stejnými objekty.
function memoryBucket() {
  const objects = new Map<string, { body: string; sha256: string | null }>()
  const writer: ErasureJournalWriter = {
    head: async (key) => (objects.has(key) ? { sha256: objects.get(key)!.sha256 } : null),
    put: async (key, body) => void objects.set(key, { body, sha256: sha(body) }),
  }
  const legacy: LegacyErasureJournal = {
    list: async (prefix) => [...objects.keys()].filter((k) => k.startsWith(prefix)).sort(),
    get: async (key) => objects.get(key)?.body ?? null,
    delete: async (key) => void objects.delete(key),
  }
  return { objects, writer, reader: legacy, legacy, raw: (key: string, body: string) => objects.set(key, { body, sha256: null }) }
}

describe('ověření položky deníku proti schématu (ADR-148)', () => {
  it('platná položka projde, chybějící pole, pole navíc, cizí typ záznamu, nesedící klíč a nevalidní JSON ne', () => {
    const e = entry()
    const key = journalKey(e.request_id)
    expect(validate(key, serializeJournalEntry(e))).toEqual({ entry: e })
    const { completed_at: _c, ...missing } = e
    expect(validate(key, JSON.stringify(missing))).toEqual({ reason: 'schema' })
    expect(validate(key, JSON.stringify({ ...e, last_name: 'Nováková' }))).toEqual({ reason: 'schema' })
    expect(validate(key, JSON.stringify({ ...e, records: [{ record_type: 'deal', record_id: randomUUID() }] }))).toEqual({ reason: 'schema' })
    expect(validate(key, JSON.stringify({ ...e, records: [] }))).toEqual({ reason: 'schema' })
    expect(validate(key, JSON.stringify({ ...e, subject_id: 'Jana Nováková' }))).toEqual({ reason: 'schema' })
    expect(validate(key, JSON.stringify({ ...e, completed_at: 'včera' }))).toEqual({ reason: 'schema' })
    expect(validate(journalKey(randomUUID()), serializeJournalEntry(e))).toEqual({ reason: 'key_mismatch' })
    expect(validate(`erasure-journal/x/${e.request_id}.json`, serializeJournalEntry(e))).toEqual({ reason: 'key_mismatch' })
    expect(validate(key, '{"request_id":')).toEqual({ reason: 'invalid_json' })
  })

  it('kanonický zápis má pevné pořadí polí bez ohledu na pořadí v objektu', () => {
    const e = entry()
    const shuffled = { completed_at: e.completed_at, records: e.records, subject_id: e.subject_id, subject_type: e.subject_type, request_id: e.request_id }
    expect(serializeJournalEntry(shuffled)).toBe(serializeJournalEntry(e))
  })
})

describe('zápis do deníku (ADR-148)', () => {
  it('zapíše položku jednou, stejný obsah nechá a jiný obsah pod stejným klíčem odmítne', async () => {
    const b = memoryBucket()
    const e = entry()
    expect(await writeJournalEntry(b.writer, e)).toBe('written')
    expect(await writeJournalEntry(b.writer, e)).toBe('exists')
    await expect(writeJournalEntry(b.writer, { ...e, completed_at: '2026-12-15T10:00:00.000Z' })).rejects.toBeInstanceOf(JournalConflictError)
    expect(JSON.parse(b.objects.get(journalKey(e.request_id))!.body)).toEqual(e)
  })

  it('objekt bez kontrolního součtu je rozpor, deník se nepřepíše', async () => {
    const b = memoryBucket()
    const e = entry()
    b.raw(journalKey(e.request_id), serializeJournalEntry(e))
    await expect(writeJournalEntry(b.writer, e)).rejects.toBeInstanceOf(JournalConflictError)
  })
})

describe('čtení deníku během přechodu ze starého prefixu (ADR-148)', () => {
  it('spojí samostatný bucket se starým prefixem, shodnou položku počítá jednou a rozpor neuplatní', async () => {
    const journal = memoryBucket()
    const legacy = memoryBucket()
    const both = entry({ completed_at: '2026-12-10T08:00:00.000Z' })
    const onlyLegacy = entry({ completed_at: '2026-12-01T08:00:00.000Z' })
    const onlyJournal = entry({ completed_at: '2026-12-12T08:00:00.000Z' })
    const conflict = entry()
    for (const e of [both, onlyJournal, conflict]) await writeJournalEntry(journal.writer, e)
    for (const e of [both, onlyLegacy]) legacy.raw(journalKey(e.request_id), JSON.stringify(e, null, 2))
    legacy.raw(journalKey(conflict.request_id), serializeJournalEntry({ ...conflict, completed_at: '2026-12-15T10:00:00.000Z' }))
    legacy.raw('erasure-journal/poskozena.json', 'není JSON')

    const r = await readJournal({ journal: journal.reader, legacy: legacy.reader, validate })
    expect(r.entries.map((e) => e.request_id)).toEqual([onlyLegacy.request_id, both.request_id, onlyJournal.request_id])
    expect(r.fromLegacy).toEqual([onlyLegacy.request_id])
    expect(r.problems).toEqual(
      expect.arrayContaining([
        { source: 'journal', key: journalKey(conflict.request_id), reason: 'conflict' },
        { source: 'legacy', key: journalKey(conflict.request_id), reason: 'conflict' },
        { source: 'legacy', key: 'erasure-journal/poskozena.json', reason: 'invalid_json' },
      ]),
    )
    expect(r.problems).toHaveLength(3)
  })
})

describe('převod starého deníku do samostatného bucketu (ADR-148)', () => {
  it('převede platné položky, smaže je ze starého prefixu, neplatné a rozpory nechá a opakovaný běh nic nezmění', async () => {
    const journal = memoryBucket()
    const legacy = memoryBucket()
    const a = entry()
    const b = entry()
    const conflict = entry()
    legacy.raw(journalKey(a.request_id), JSON.stringify(a))
    legacy.raw(journalKey(b.request_id), JSON.stringify(b))
    // Pod staré verze během rolling deploy zapsal i do nového bucketu, stejný obsah se jen porovná.
    await writeJournalEntry(journal.writer, b)
    await writeJournalEntry(journal.writer, conflict)
    legacy.raw(journalKey(conflict.request_id), serializeJournalEntry({ ...conflict, subject_id: randomUUID() }))
    legacy.raw(journalKey(randomUUID()), serializeJournalEntry(entry()))

    const first = await migrateLegacyJournal(legacy.legacy, journal.writer, validate)
    expect(first.migrated).toBe(2)
    expect(first.problems.map((p) => p.reason).sort()).toEqual(['conflict', 'key_mismatch'])
    expect(JSON.parse(journal.objects.get(journalKey(a.request_id))!.body)).toEqual(a)
    expect(legacy.objects.has(journalKey(a.request_id))).toBe(false)
    expect(legacy.objects.has(journalKey(b.request_id))).toBe(false)
    expect(legacy.objects.has(journalKey(conflict.request_id))).toBe(true)
    // Rozpor nepřepsal položku v novém bucketu.
    expect(JSON.parse(journal.objects.get(journalKey(conflict.request_id))!.body)).toEqual(conflict)

    const again = await migrateLegacyJournal(legacy.legacy, journal.writer, validate)
    expect(again.migrated).toBe(0)
    expect(again.problems).toHaveLength(2)
  })

  it('starý deník nesahá mimo prefix erasure-journal/', async () => {
    const calls: string[] = []
    const legacy = legacyErasureJournal({
      list: async (p) => (calls.push(`list ${p}`), ['erasure-journal/a.json', 'attachments/x']),
      getText: async (k) => (calls.push(`get ${k}`), null),
      delete: async (k) => void calls.push(`delete ${k}`),
    })
    expect(await legacy.list('erasure-journal/')).toEqual(['erasure-journal/a.json'])
    await expect(legacy.delete('attachments/x')).rejects.toThrow(/není ve starém deníku/)
    await expect(legacy.get('attachments/x')).rejects.toThrow(/není ve starém deníku/)
    await expect(legacy.list('')).rejects.toThrow()
    expect(calls).toEqual(['list erasure-journal/'])
  })
})

describe('porovnání dokončených žádostí s deníkem přes SHA-256 (ADR-159)', () => {
  it('rozliší platnou položku, chybějící, jen ve starém prefixu, jiný obsah v deníku a neplatnou nebo jinou ve starém prefixu', async () => {
    const journal = memoryBucket()
    const legacy = memoryBucket()
    const [ok, missing, onlyLegacy, tampered, noChecksum, legacyBad, legacyOther] = Array.from({ length: 7 }, () => entry())
    await writeJournalEntry(journal.writer, ok!)
    legacy.raw(journalKey(onlyLegacy!.request_id), JSON.stringify(onlyLegacy, null, 2))
    await writeJournalEntry(journal.writer, { ...tampered!, subject_type: 'lead' })
    journal.raw(journalKey(noChecksum!.request_id), serializeJournalEntry(noChecksum!))
    legacy.raw(journalKey(legacyBad!.request_id), '{')
    legacy.raw(journalKey(legacyOther!.request_id), serializeJournalEntry({ ...legacyOther!, completed_at: '2026-12-01T00:00:00.000Z' }))
    // Zapisovač vidí jen HeadObject, obsah bucketu deníku kontrola nečte.
    const heads: string[] = []
    const probe = async (key: string) => (heads.push(key), journal.writer.head(key))

    const r = await checkCompleted([ok!, missing!, onlyLegacy!, tampered!, noChecksum!, legacyBad!, legacyOther!], probe, legacy.reader, validate)
    expect(r.completed).toBe(7)
    expect(r.missing).toEqual([missing!.request_id])
    expect(r.legacy_only).toEqual([onlyLegacy!.request_id])
    expect(r.problems).toEqual([
      { source: 'journal', key: journalKey(tampered!.request_id), reason: 'mismatch' },
      { source: 'journal', key: journalKey(noChecksum!.request_id), reason: 'mismatch' },
      { source: 'legacy', key: journalKey(legacyBad!.request_id), reason: 'invalid_json' },
      { source: 'legacy', key: journalKey(legacyOther!.request_id), reason: 'mismatch' },
    ])
    expect(heads).toHaveLength(7)
  })
})

describe('konfigurace deníku (ADR-148)', () => {
  const base = { DATABASE_URL: 'x', OIDC_ISSUER: 'https://a', OIDC_AUDIENCE: 'a', INBOUND_HOST: 'i.example', USER_STATUS_SYNC: 'disabled', S3_BUCKET: 'crm', S3_ACCESS_KEY_ID: 'att', S3_ENDPOINT: 'https://s3.example', S3_FORCE_PATH_STYLE: 'true', QUOTA_BACKEND: 'local' }
  const journal = { ERASURE_JOURNAL_S3_BUCKET: 'crm-journal', ERASURE_JOURNAL_S3_ACCESS_KEY_ID: 'jw', ERASURE_JOURNAL_S3_SECRET_ACCESS_KEY: 'js' }

  it('bez bucketu nebo klíčů deníku aplikace ani nástroje nenaběhnou', () => {
    expect(() => loadConfig(base)).toThrow(/ERASURE_JOURNAL_S3_BUCKET/)
    expect(() => loadConfig({ ...base, ERASURE_JOURNAL_S3_BUCKET: 'crm-journal' })).toThrow(/ERASURE_JOURNAL_S3_ACCESS_KEY_ID/)
    expect(() => loadConfig({ ...base, ...journal, ERASURE_JOURNAL_S3_SECRET_ACCESS_KEY: '' })).toThrow(/ERASURE_JOURNAL_S3_SECRET_ACCESS_KEY/)
    expect(() => loadErasureToolConfig({ DATABASE_URL: 'x', S3_BUCKET: 'crm' })).toThrow(/ERASURE_JOURNAL_S3_BUCKET/)
  })

  it('stejný bucket nebo stejný klíč jako u příloh zastaví start', () => {
    expect(() => loadConfig({ ...base, ...journal, ERASURE_JOURNAL_S3_BUCKET: 'crm' })).toThrow(/jiný bucket/)
    expect(() => loadConfig({ ...base, ...journal, ERASURE_JOURNAL_S3_ACCESS_KEY_ID: 'att' })).toThrow(/jiný klíč/)
    // Stejný název bucketu v jiné službě je jiný bucket.
    expect(loadConfig({ ...base, ...journal, ERASURE_JOURNAL_S3_BUCKET: 'crm', ERASURE_JOURNAL_S3_ENDPOINT: 'https://journal.example' }).erasureJournal.bucket).toBe('crm')
  })

  it('endpoint, region a styl adres převezme z úložiště příloh, klíče nikdy', () => {
    const c = loadConfig({ ...base, ...journal })
    expect(c.erasureJournal).toMatchObject({ endpoint: 'https://s3.example', region: 'eu-central-1', bucket: 'crm-journal', forcePathStyle: true, accessKeyId: 'jw', secretAccessKey: 'js' })
    expect(c.erasureJournal.schemaPath).toMatch(/docs\/provoz\/schemas\/erasure-journal-entry\.v1\.json$/)
    const tool = loadErasureToolConfig({ DATABASE_URL: 'x', S3_BUCKET: 'crm', ...journal, ERASURE_JOURNAL_S3_REGION: 'eu-west-1' })
    expect(tool.erasureJournal.region).toBe('eu-west-1')
    expect(tool).not.toHaveProperty('oidcIssuer')
  })
})

describe.skipIf(!DATABASE_URL)('reapply-erasures s ověřením položek (ADR-133, ADR-148)', () => {
  let t: TestApp
  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
  })
  afterAll(async () => {
    await t?.close()
  })

  it('jedna neplatná položka mezi platnými zastaví celé uplatnění, po vyřešení se platné uplatní v pořadí dokončení (ADR-159)', async () => {
    const journal = memoryBucket()
    const legacy = memoryBucket()
    const later = entry({ completed_at: '2026-12-12T08:00:00.000Z' })
    const earlier = entry({ completed_at: '2026-12-02T08:00:00.000Z' })
    await writeJournalEntry(journal.writer, later)
    legacy.raw(journalKey(earlier.request_id), JSON.stringify(earlier))
    const bad = entry()
    journal.raw(journalKey(bad.request_id), JSON.stringify({ ...bad, records: [{ record_type: 'deal', record_id: randomUUID() }] }))
    const log: string[] = []
    const sources = { journal: journal.reader, legacy: legacy.reader, validate }
    const reapplied = async () =>
      (await t.db.selectFrom('platform.audit_events').select('entity_id').where('action', '=', 'privacy.erasure_reapplied').where('entity_id', 'in', [earlier.request_id, later.request_id, bad.request_id]).execute()).map((a) => a.entity_id)

    const stopped = await reapplyErasures(t.db, modules, sources, (m) => log.push(m))
    expect(stopped).toEqual({ applied: false, requests: 0, counts: {}, legacy: 1, invalid: [{ source: 'journal', key: journalKey(bad.request_id), reason: 'schema' }] })
    expect(log.some((l) => l.startsWith('výmaz'))).toBe(false)
    expect(log.join('\n')).not.toContain('deal')
    expect(await reapplied()).toEqual([])

    // Rozpor mezi umístěními zastaví uplatnění stejně.
    journal.objects.delete(journalKey(bad.request_id))
    legacy.raw(journalKey(later.request_id), serializeJournalEntry({ ...later, completed_at: '2026-12-13T08:00:00.000Z' }))
    const conflict = await reapplyErasures(t.db, modules, sources)
    expect(conflict.applied).toBe(false)
    expect(conflict.invalid.map((p) => p.reason)).toEqual(['conflict', 'conflict'])
    expect(await reapplied()).toEqual([])

    legacy.objects.delete(journalKey(later.request_id))
    const r = await reapplyErasures(t.db, modules, sources, (m) => log.push(m))
    expect(r).toMatchObject({ applied: true, requests: 2, legacy: 1, invalid: [] })
    expect(log.filter((l) => l.startsWith('výmaz'))).toEqual([`výmaz ${earlier.request_id} uplatněn znovu`, `výmaz ${later.request_id} uplatněn znovu`])
    expect((await reapplied()).sort()).toEqual([earlier.request_id, later.request_id].sort())
  })

  it('kontrola deníku najde dokončenou žádost bez položky, položku jen ve starém prefixu a neplatnou položku', async () => {
    const completed = async () => {
      const e = entry()
      await sql`INSERT INTO privacy.erasure_requests (id, subject_type, subject_id, requested_subject_id, status, included_records, reason_code, requested_by, completed_at)
        VALUES (${e.request_id}, 'contact', ${e.subject_id}, ${e.subject_id}, 'completed', ${JSON.stringify([{ ...e.records[0], inclusion: 'subject' }])}::jsonb, 'subject_request', ${randomUUID()}, ${e.completed_at})`.execute(t.db)
      return e
    }
    const [inJournal, inLegacy, missing] = [await completed(), await completed(), await completed()]
    const journal = memoryBucket()
    const legacy = memoryBucket()
    await writeJournalEntry(journal.writer, inJournal)
    await writeJournalEntry(journal.writer, entry())
    legacy.raw(journalKey(inLegacy.request_id), JSON.stringify(inLegacy))
    const sources = { journal: journal.reader, legacy: legacy.reader, validate }

    expect((await verifyJournal(await completedJournalEntries(t.db), sources)).verification).toEqual({ completed: 3, journal_entries: 2, legacy_entries: 1, missing: [missing.request_id], legacy_only: [inLegacy.request_id], journal_only: 1, invalid: [], ok: false })
    await writeJournalEntry(journal.writer, missing)
    expect(await migrateLegacyJournal(legacy.legacy, journal.writer, validate)).toEqual({ migrated: 1, problems: [] })
    expect((await verifyJournal(await completedJournalEntries(t.db), sources)).verification).toMatchObject({ completed: 3, journal_entries: 4, legacy_entries: 0, missing: [], legacy_only: [], ok: true })
    journal.raw('erasure-journal/cizi.json', serializeJournalEntry(entry()))
    expect((await verifyJournal(await completedJournalEntries(t.db), sources)).verification).toMatchObject({ invalid: [{ source: 'journal', key: 'erasure-journal/cizi.json', reason: 'key_mismatch' }], ok: false })
    // Položka se správným tvarem, ale jiným obsahem, než vyplývá z žádosti.
    journal.objects.delete('erasure-journal/cizi.json')
    journal.raw(journalKey(inJournal.request_id), serializeJournalEntry({ ...inJournal, subject_type: 'lead' }))
    const last = await verifyJournal(await completedJournalEntries(t.db), sources)
    expect(last.verification).toMatchObject({ invalid: [{ source: 'journal', key: journalKey(inJournal.request_id), reason: 'mismatch' }], ok: false })
    // Úplná kontrola uloží výsledek jako denní kontrola, metriky pak odpovídají výstupu nástroje.
    await recordJournalCheck(t.db, last.check, new Date())
    expect(await t.db.selectFrom('privacy.journal_checks').select(['completed', 'missing', 'invalid', 'conflict', 'legacy_only']).executeTakeFirstOrThrow()).toEqual({ completed: 3, missing: 0, invalid: 1, conflict: 0, legacy_only: 0 })
  })

  it.skipIf(!S3)('úloha privacy.erasure_journal_migrate převede starý deník a neplatnou položku nahlásí chybou bez obsahu', async () => {
    const attachments = testBucket(TEST_LEGACY_BUCKET)
    const e = entry()
    await putRawObject(TEST_LEGACY_BUCKET, journalKey(e.request_id), JSON.stringify(e))
    expect(await t.scheduler.run('privacy.erasure_journal_migrate')).toBeGreaterThanOrEqual(1)
    expect(await attachments.getText(journalKey(e.request_id))).toBeNull()
    expect(await testJournalReader().get(journalKey(e.request_id))).toBe(serializeJournalEntry(e))

    const badKey = journalKey(randomUUID())
    await putRawObject(TEST_LEGACY_BUCKET, badKey, JSON.stringify({ ...e, last_name: 'Nováková' }))
    try {
      const failure = await t.scheduler.run('privacy.erasure_journal_migrate').catch((err: Error) => err)
      expect(failure).toBeInstanceOf(Error)
      expect((failure as Error).message).toContain(`${badKey} (schema)`)
      expect((failure as Error).message).not.toContain('Nováková')
      expect(await attachments.getText(badKey)).not.toBeNull()
    } finally {
      await attachments.delete(badKey)
    }
  })
})

describe.skipIf(!S3)('deník v samostatném bucketu S3 (ADR-129, ADR-148)', () => {
  const journalBucket = `crm-journal-${randomUUID().slice(0, 8)}`
  const legacyBucket = `crm-legacy-${randomUUID().slice(0, 8)}`
  beforeAll(async () => {
    await createTestBucket(journalBucket)
    await createTestBucket(legacyBucket)
  })

  it('zapisovač posílá SHA-256 a čtenář čte jen bucket deníku', async () => {
    const writer = s3ErasureJournalWriter(journalConfig(journalBucket))
    const reader = s3ErasureJournalReader(journalConfig(journalBucket))
    const e = entry()
    expect(await writeJournalEntry(writer, e)).toBe('written')
    expect(await writer.head(journalKey(e.request_id))).toEqual({ sha256: sha(serializeJournalEntry(e)) })
    expect(await writeJournalEntry(writer, e)).toBe('exists')
    expect(await reader.get(journalKey(e.request_id))).toBe(serializeJournalEntry(e))
    expect(await reader.list('erasure-journal/')).toContain(journalKey(e.request_id))
    expect(await testBucket(legacyBucket).getText(journalKey(e.request_id))).toBeNull()
    await expect(writeJournalEntry(writer, { ...e, subject_type: 'lead' })).rejects.toBeInstanceOf(JournalConflictError)
  })

  it('převod z prefixu v bucketu příloh do samostatného bucketu je úplný a opakovatelný', async () => {
    const attachments = testBucket(legacyBucket)
    const legacy = legacyErasureJournal(attachments)
    const writer = s3ErasureJournalWriter(journalConfig(journalBucket))
    const reader = s3ErasureJournalReader(journalConfig(journalBucket))
    const entries = [entry(), entry(), entry()]
    for (const e of entries) await putRawObject(legacyBucket, journalKey(e.request_id), JSON.stringify(e))
    await putRawObject(legacyBucket, 'attachments/jiny-soubor', 'x')

    const before = await readJournal({ journal: reader, legacy, validate })
    expect(before.fromLegacy.sort()).toEqual(entries.map((e) => e.request_id).sort())

    expect(await migrateLegacyJournal(legacy, writer, validate)).toEqual({ migrated: 3, problems: [] })
    expect(await legacy.list('erasure-journal/')).toEqual([])
    expect(await attachments.getText('attachments/jiny-soubor')).toBe('x')
    const after = await readJournal({ journal: reader, legacy, validate })
    expect(after.fromLegacy).toEqual([])
    expect(after.problems).toEqual([])
    for (const e of entries) expect(after.inJournal.has(e.request_id)).toBe(true)
    expect(await migrateLegacyJournal(legacy, writer, validate)).toEqual({ migrated: 0, problems: [] })
  })
})

describe.skipIf(!DATABASE_URL)('denní kontrola deníku úlohou privacy.erasure_journal_check (ADR-159)', () => {
  let t: TestApp
  const journal = memoryBucket()
  const legacy = memoryBucket()
  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!, { erasureJournal: { writer: journal.writer, legacy: legacy.legacy, validate } })
  })
  afterAll(async () => {
    await t?.close()
  })

  const completed = async (completedAt: Date) => {
    const e = entry({ completed_at: completedAt.toISOString() })
    await sql`INSERT INTO privacy.erasure_requests (id, subject_type, subject_id, requested_subject_id, status, included_records, reason_code, requested_by, completed_at)
      VALUES (${e.request_id}, 'contact', ${e.subject_id}, ${e.subject_id}, 'completed', ${JSON.stringify([{ ...e.records[0], inclusion: 'subject' }])}::jsonb, 'subject_request', ${randomUUID()}, ${e.completed_at})`.execute(t.db)
    return e
  }
  const gauges = async () => {
    const privacy = t.modules.find((m) => m.id === 'privacy')!
    return Object.fromEntries(await Promise.all((privacy.gauges ?? []).filter((g) => g.name.startsWith('crm_erasure_journal_')).map(async (g) => [g.name, await g.read(t.db)] as const)))
  }

  it('vystaví počty chybějících, neplatných a nepřevedených položek a čas kontroly, běží nejvýš jednou za 23 hodin', async () => {
    expect(await gauges()).toEqual({
      crm_erasure_journal_missing: 0,
      crm_erasure_journal_invalid: 0,
      crm_erasure_journal_conflict: 0,
      crm_erasure_journal_legacy_only: 0,
      crm_erasure_journal_last_check_timestamp_seconds: 0,
    })
    const hourAgo = new Date(Date.now() - 3600_000)
    const [ok, missing, tampered, inLegacy, conflict] = [await completed(hourAgo), await completed(hourAgo), await completed(hourAgo), await completed(hourAgo), await completed(hourAgo)]
    // Žádost dokončená právě teď odběratel ještě nemusel zapsat, kontrola ji vynechá.
    await completed(new Date())
    await writeJournalEntry(journal.writer, ok)
    await writeJournalEntry(journal.writer, { ...tampered, subject_type: 'lead' })
    legacy.raw(journalKey(inLegacy.request_id), JSON.stringify(inLegacy))
    legacy.raw(journalKey(conflict.request_id), serializeJournalEntry({ ...conflict, completed_at: '2026-01-01T00:00:00.000Z' }))

    expect(await t.scheduler.run('privacy.erasure_journal_check')).toBe(5)
    const g = await gauges()
    expect(g).toMatchObject({ crm_erasure_journal_missing: 1, crm_erasure_journal_invalid: 1, crm_erasure_journal_conflict: 1, crm_erasure_journal_legacy_only: 1 })
    expect(Math.abs(g.crm_erasure_journal_last_check_timestamp_seconds! - Date.now() / 1000)).toBeLessThan(60)
    const row = await t.db.selectFrom('privacy.journal_checks').select('problems').executeTakeFirstOrThrow()
    expect(row.problems).toEqual(
      expect.arrayContaining([
        { source: 'journal', key: journalKey(missing.request_id), reason: 'missing' },
        { source: 'journal', key: journalKey(tampered.request_id), reason: 'mismatch' },
        { source: 'legacy', key: journalKey(conflict.request_id), reason: 'mismatch' },
      ]),
    )

    // Další běh do 23 hodin nic nekontroluje.
    expect(await t.scheduler.run('privacy.erasure_journal_check')).toBe(0)

    // Po nápravě a uplynutí lhůty kontrola vynuluje počty.
    await writeJournalEntry(journal.writer, missing)
    journal.objects.delete(journalKey(tampered.request_id))
    await writeJournalEntry(journal.writer, tampered)
    legacy.objects.delete(journalKey(conflict.request_id))
    await writeJournalEntry(journal.writer, conflict)
    expect(await migrateLegacyJournal(legacy.legacy, journal.writer, validate)).toMatchObject({ migrated: 1 })
    await t.db.updateTable('privacy.journal_checks').set({ checked_at: new Date(Date.now() - 24 * 3600_000) }).execute()
    expect(await t.scheduler.run('privacy.erasure_journal_check')).toBe(5)
    expect(await gauges()).toMatchObject({ crm_erasure_journal_missing: 0, crm_erasure_journal_invalid: 0, crm_erasure_journal_conflict: 0, crm_erasure_journal_legacy_only: 0 })
  })
})
