import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3'
import { journalKey, journalStartAfter, journalValidators, JournalRejected, Journals, s3Journal } from '../src/platform/journal.js'
import { JOURNAL_SCHEMA_DIR, MemoryJournal, TENANT } from './helpers.js'

const endpoint = process.env.TEST_S3_ENDPOINT

// Deníky souhlasů a výmazů v bucketu jen pro zápis se schématem v repozitáři (ADR-148, ADR-243, ADR-244).
describe('deníky', () => {
  const validators = journalValidators(JOURNAL_SCHEMA_DIR)
  const entry = (occurredAt: string) => ({ schema_version: 1, entry_id: randomUUID(), tenant_id: TENANT, occurred_at: occurredAt, action: 'unsubscribe', channel: 'one_click', subscriber_id: randomUUID(), email_hash: 'a'.repeat(64), purpose_key: 'newsletter', purpose_version: 1, evidence_id: randomUUID() })

  it('příklady ve schématech projdou vlastním schématem', async () => {
    const { readFileSync } = await import('node:fs')
    for (const [name, file] of [['consent', 'consent-journal-entry.v1.json'], ['erasure', 'erasure-journal-entry.v1.json']] as const) {
      const schema = JSON.parse(readFileSync(`${JOURNAL_SCHEMA_DIR}/${file}`, 'utf8')) as { examples: unknown[] }
      expect(validators[name](schema.examples[0]), name).toBe(true)
    }
  })

  it('neplatná položka se nezapíše a selhání úložiště hlásí JournalRejected', async () => {
    const mem = new MemoryJournal()
    const j = new Journals({ consent: mem, erasure: mem }, validators)
    await expect(j.write('consent', { tenant_id: TENANT, occurred_at: new Date().toISOString(), entry_id: randomUUID(), email: 'a@example.com' })).rejects.toThrow(/neodpovídá schématu/)
    mem.failNext = true
    await expect(j.write('consent', entry(new Date().toISOString()))).rejects.toBeInstanceOf(JournalRejected)
    expect(mem.objects.size).toBe(0)
  })

  it('klíč řadí položky podle času a čtení začíná dnem bodu obnovy', () => {
    const k1 = journalKey(TENANT, new Date('2026-12-28T23:59:59.000Z'), 'a')
    const k2 = journalKey(TENANT, new Date('2026-12-29T00:00:01.000Z'), 'b')
    expect(k1 < k2).toBe(true)
    const start = journalStartAfter(TENANT, new Date('2026-12-29T10:00:00Z'))
    expect(k1 > start).toBe(false)
    expect(k2 > start).toBe(true)
  })

  it('S3: zápis s kontrolním součtem SHA-256, výpis od bodu obnovy po stránkách a čtení', async () => {
    if (!endpoint) throw new Error('Test deníku v S3 potřebuje TEST_S3_ENDPOINT na S3Mock')
    const bucket = `mk-journal-${randomUUID().slice(0, 8)}`
    await new S3Client({ region: 'eu-central-1', endpoint, forcePathStyle: true, credentials: { accessKeyId: 'x', secretAccessKey: 'x' } }).send(new CreateBucketCommand({ Bucket: bucket }))
    const s3 = s3Journal({ endpoint, region: 'eu-central-1', bucket, accessKeyId: 'x', secretAccessKey: 'x', forcePathStyle: true })
    const j = new Journals({ consent: s3, erasure: s3 }, validators)
    const old = entry('2026-12-27T10:00:00.000Z')
    const recent = [entry('2026-12-29T09:00:00.000Z'), entry('2026-12-29T11:00:00.000Z')]
    for (const e of [old, ...recent]) await j.write('consent', e)
    const keys: string[] = []
    for await (const k of s3.list(`${TENANT}/`, journalStartAfter(TENANT, new Date('2026-12-29T10:00:00Z')))) keys.push(k)
    expect(keys).toHaveLength(2)
    const read = await Promise.all(keys.map(async (k) => JSON.parse((await s3.get(k)).toString('utf8')).entry_id))
    expect(read).toEqual(recent.map((e) => e.entry_id))
  })
})
