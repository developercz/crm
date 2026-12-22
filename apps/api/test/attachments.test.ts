import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { contract, createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const S3 = process.env.TEST_S3_ENDPOINT
const SALES = randomUUID()
const OTHER = randomUUID()
const ADMIN = randomUUID()
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')

describe.skipIf(!DATABASE_URL || !S3)('přílohy (ADR-51, ADR-89, ADR-99, ADR-106)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  let contactId: string

  const req = (method: string, url: string, who: string, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(method === 'POST' && !url.endsWith('/download') ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    auth.sales = `Bearer ${await t.token(SALES, ['sales'])}`
    auth.other = `Bearer ${await t.token(OTHER, ['sales'])}`
    auth.admin = `Bearer ${await t.token(ADMIN, ['admin'])}`
    contactId = (await req('POST', '/v1/contacts', 'sales', { last_name: 'Příloha', owner_id: SALES })).json().id
  })
  afterAll(async () => {
    await t?.close()
  })

  const upload = async (body: Buffer, extra: object = {}, content = body, who = 'sales') => {
    const init = await req('POST', '/v1/attachments', who, { parent_type: 'contact', parent_id: contactId, filename: 'smlouva.pdf', mime: 'application/pdf', size_bytes: body.length, sha256: sha(body), ...extra })
    expect(init.statusCode).toBe(201)
    const u = init.json()
    expect(contract.validateSchema('AttachmentUpload', u)).toEqual([])
    await fetch(u.upload_url, { method: 'PUT', headers: u.upload_headers, body: new Uint8Array(content) })
    return { u, complete: () => req('POST', `/v1/attachments/${u.id}/complete`, who, undefined, '"1"') }
  }

  it('nahrání, potvrzení, událost a stažení s auditem', async () => {
    const body = Buffer.from('Smlouva verze 1')
    const { u, complete } = await upload(body)
    const done = await complete()
    expect(done.statusCode).toBe(200)
    expect(contract.validateSchema('Attachment', done.json())).toEqual([])
    expect(done.json()).toMatchObject({ status: 'available', version: 1, sha256: sha(body) })
    const ev = await t.db.selectFrom('platform.outbox').select('data').where('aggregate_id', '=', u.id).where('type', '=', 'attachment.available').executeTakeFirstOrThrow()
    expect(ev.data).toMatchObject({ document_id: u.document_id, version: 1, parent_type: 'contact', source: 'upload' })
    const dl = await req('POST', `/v1/attachments/${u.id}/download`, 'sales')
    expect(dl.headers['cache-control']).toBe('no-store')
    const file = await fetch(dl.json().download_url)
    expect(Buffer.from(await file.arrayBuffer()).equals(body)).toBe(true)
    const audit = await t.db.selectFrom('platform.audit_events').select('action').where('entity_id', '=', u.id).execute()
    expect(audit.map((a) => a.action)).toContain('attachment.downloaded')
  })

  it('nahrání jde na dočasný klíč, potvrzení ho zkopíruje a nové PUT trvalý soubor nezmění (ADR-129)', async () => {
    const body = Buffer.from('Smlouva k podpisu')
    const { u, complete } = await upload(body)
    expect(new URL(u.upload_url).pathname).toContain(`/uploads/${u.id}`)
    expect((await complete()).statusCode).toBe(200)
    // Stejná URL platí dál, ale míří jen na dočasný klíč.
    const again = await fetch(u.upload_url, { method: 'PUT', headers: u.upload_headers, body: new Uint8Array(body) })
    expect(again.ok).toBe(true)
    const row = await t.db.selectFrom('attachments.attachments').select(['storage_key', 'upload_key']).where('id', '=', u.id).executeTakeFirstOrThrow()
    expect(row.storage_key).not.toBe(row.upload_key)
    const file = await fetch((await req('POST', `/v1/attachments/${u.id}/download`, 'sales')).json().download_url)
    expect(Buffer.from(await file.arrayBuffer()).equals(body)).toBe(true)
    // Po vypršení URL úklid dočasný klíč smaže i u potvrzené verze.
    await t.db.updateTable('attachments.attachments').set({ upload_expires_at: sql<Date>`now() - interval '1 hour'` }).where('id', '=', u.id).execute()
    expect(await t.scheduler.run('attachments.pending_cleanup')).toBeGreaterThanOrEqual(1)
    const after = await t.db.selectFrom('attachments.attachments').select(['status', 'upload_key']).where('id', '=', u.id).executeTakeFirstOrThrow()
    expect(after).toEqual({ status: 'available', upload_key: null })
  })

  it('k aktivitě zamčeného kontaktu příloha nevznikne (ADR-89, ADR-129)', async () => {
    const locked = (await req('POST', '/v1/contacts', 'sales', { last_name: 'Zamčená', owner_id: SALES })).json()
    const activity = (await req('POST', '/v1/activities', 'sales', { kind: 'call', occurred_at: '2026-12-01T10:00:00Z', contact_id: locked.id })).json()
    await t.db.updateTable('core.contacts').set({ erasure_pending: true }).where('id', '=', locked.id).execute()
    const body = Buffer.from('x')
    const res = await req('POST', '/v1/attachments', 'sales', { parent_type: 'activity', parent_id: activity.id, filename: 'a.pdf', mime: 'application/pdf', size_bytes: 1, sha256: sha(body) })
    expect(res.statusCode).toBe(409)
  })

  it('příloha poznámky: počet v průběhu záznamu a viditelnost podle navázaného záznamu, ne jen podle autora (ADR-28)', async () => {
    // Poznámku k obchodníkovu kontaktu zapíše admin. Obchodník ji vidí v průběhu kontaktu, proto musí vidět i její přílohy.
    const note = (await req('POST', '/v1/activities', 'admin', { kind: 'note', occurred_at: '2026-12-02T10:00:00Z', subject: 'Poznámka', contact_id: contactId })).json()
    expect(note.attachment_count).toBe(0)
    const plain = (await req('POST', '/v1/activities', 'sales', { kind: 'call', occurred_at: '2026-12-02T09:00:00Z', contact_id: contactId })).json()
    const v1 = await upload(Buffer.from('Fotka tabule'), { parent_type: 'activity', parent_id: note.id, filename: 'tabule.png', mime: 'image/png' }, undefined, 'admin')
    expect((await v1.complete()).statusCode).toBe(200)
    const v2 = await upload(Buffer.from('Fotka tabule 2'), { parent_type: 'activity', parent_id: note.id, filename: 'tabule.png', mime: 'image/png', document_id: v1.u.document_id }, undefined, 'admin')
    expect((await v2.complete()).statusCode).toBe(200)
    const other = await upload(Buffer.from('Zápis'), { parent_type: 'activity', parent_id: note.id, filename: 'zapis.txt', mime: 'text/plain' }, undefined, 'admin')
    expect((await other.complete()).statusCode).toBe(200)
    // Nepotvrzené nahrání se nepočítá.
    await upload(Buffer.from('Rozpracované'), { parent_type: 'activity', parent_id: note.id, filename: 'x.txt', mime: 'text/plain' }, undefined, 'admin')

    const timeline = (await req('GET', `/v1/activities?contact_id=${contactId}`, 'sales')).json().items as { id: string; attachment_count?: number }[]
    for (const a of timeline) expect(contract.validateSchema('Activity', a)).toEqual([])
    expect(timeline.find((a) => a.id === note.id)!.attachment_count).toBe(2)
    expect(timeline.find((a) => a.id === plain.id)!.attachment_count).toBe(0)

    const list = await req('GET', `/v1/attachments?parent_type=activity&parent_id=${note.id}`, 'sales')
    expect(list.json().items.map((a: { filename: string; version: number }) => [a.filename, a.version])).toEqual(expect.arrayContaining([['tabule.png', 2], ['zapis.txt', 1]]))
    expect((await req('POST', `/v1/attachments/${other.u.id}/download`, 'sales')).statusCode).toBe(200)
    // Obchodník mimo rozsah autora i kontaktu přílohu nevidí.
    expect((await req('GET', `/v1/attachments?parent_type=activity&parent_id=${note.id}`, 'other')).json().items).toEqual([])
    expect((await req('POST', `/v1/attachments/${other.u.id}/download`, 'other')).statusCode).toBe(404)

    // S vypnutým modulem příloh počet chybí (ADR-137).
    const flag = (enabled: boolean, ifMatch?: string) =>
      t.app.inject({ method: 'PUT', url: '/v1/settings/features/module.attachments', headers: { authorization: auth.admin!, ...(ifMatch ? { 'if-match': ifMatch } : {}) }, payload: { enabled, reason: 'test počtu příloh' } })
    expect((await flag(false)).statusCode).toBe(200)
    try {
      const items = (await req('GET', `/v1/activities?contact_id=${contactId}`, 'sales')).json().items as { attachment_count?: number }[]
      expect(items.length).toBeGreaterThan(0)
      expect(items.every((a) => a.attachment_count === undefined)).toBe(true)
    } finally {
      expect((await flag(true, '"1"')).statusCode).toBe(200)
    }
  })

  it('podvržený obsah úložiště odmítne a potvrzení verzi označí jako rejected', async () => {
    const { u, complete } = await upload(Buffer.from('Původní obsah'), {}, Buffer.from('Podvržený obsah'))
    const res = await complete()
    expect(res.statusCode).toBe(422)
    expect(res.headers['content-type']).toContain('application/problem+json')
    expect((await req('GET', `/v1/attachments/${u.id}`, 'sales')).json().status).toBe('rejected')
  })

  it('verze dokumentu: nová verze se stejným rodičem, seznam vrací nejnovější', async () => {
    const v1 = await upload(Buffer.from('Dokument v1'))
    await v1.complete()
    const v2 = await upload(Buffer.from('Dokument v2'), { document_id: v1.u.document_id })
    expect(v2.u.version).toBe(2)
    await v2.complete()
    const latest = (await req('GET', `/v1/attachments?parent_type=contact&parent_id=${contactId}`, 'sales')).json().items.filter((a: { document_id: string }) => a.document_id === v1.u.document_id)
    expect(latest.map((a: { version: number }) => a.version)).toEqual([2])
    const all = (await req('GET', `/v1/attachments?document_id=${v1.u.document_id}`, 'sales')).json().items
    expect(all.map((a: { version: number }) => a.version)).toEqual([2, 1])
    const account = (await req('POST', '/v1/accounts', 'sales', { name: 'Jiný rodič', owner_id: SALES })).json()
    const wrong = await req('POST', '/v1/attachments', 'sales', { parent_type: 'account', parent_id: account.id, document_id: v1.u.document_id, filename: 'x.pdf', mime: 'application/pdf', size_bytes: 1, sha256: sha(Buffer.from('x')) })
    expect(wrong.statusCode).toBe(422)
    const archived = await req('POST', `/v1/attachments/${v2.u.id}/archive`, 'sales', undefined, '"2"')
    expect(archived.json().status).toBe('archived')
    expect((await req('POST', `/v1/attachments/${v2.u.id}/archive`, 'sales', undefined, '"3"')).statusCode).toBe(409)
  })

  it('cizí příloha 404, zamčený rodič 409 a úklid nepotvrzených nahrání', async () => {
    const { u } = await upload(Buffer.from('Nedokončeno'))
    expect((await req('GET', `/v1/attachments/${u.id}`, 'other')).statusCode).toBe(404)
    await sql`UPDATE attachments.attachments SET upload_expires_at = now() - interval '1 hour' WHERE id = ${u.id}::uuid`.execute(t.db)
    expect(await t.scheduler.run('attachments.pending_cleanup')).toBe(1)
    expect((await req('GET', `/v1/attachments/${u.id}`, 'sales')).json().status).toBe('rejected')
    await t.db.updateTable('core.contacts').set({ erasure_pending: true }).where('id', '=', contactId).execute()
    const locked = await req('POST', '/v1/attachments', 'sales', { parent_type: 'contact', parent_id: contactId, filename: 'x.pdf', mime: 'application/pdf', size_bytes: 1, sha256: sha(Buffer.from('x')) })
    expect(locked.statusCode).toBe(409)
  })
})
