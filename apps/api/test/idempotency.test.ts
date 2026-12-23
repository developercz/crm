import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { contract, createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const S3 = process.env.TEST_S3_ENDPOINT
const ADMIN = randomUUID()
const SALES = randomUUID()
const SALES2 = randomUUID()
const MANAGER = randomUUID()
const czk = (amount: string) => ({ amount, currency: 'CZK' })

// Klíče idempotence bez osobních údajů a opakování s aktuálním stavem záznamu (ADR-142).
describe.skipIf(!DATABASE_URL)('idempotence bez osobních údajů (ADR-142)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  let pipelineId: string

  const send = (method: string, url: string, who: string, key: string | null, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(key ? { 'idempotency-key': key } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })
  const keyRow = (key: string) => t.db.selectFrom('platform.idempotency_keys').selectAll().where('key', '=', key).executeTakeFirstOrThrow()

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    auth.admin = await t.signIn(ADMIN, ['admin'])
    auth.sales = await t.signIn(SALES, ['sales'])
    auth.sales2 = await t.signIn(SALES2, ['sales'])
    auth.manager = await t.signIn(MANAGER, ['manager'])
    const stages = [
      { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
      { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 20, is_won: true },
      { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 30, is_lost: true },
    ]
    pipelineId = (await send('POST', '/v1/pipelines', 'admin', randomUUID(), { name: 'Idempotence', stages })).json().id
  })
  afterAll(async () => {
    await t?.close()
  })

  it('klíč u založení kontaktu nenese jméno, e-mail ani telefon a tělo se neukládá', async () => {
    const key = randomUUID()
    const res = await send('POST', '/v1/contacts', 'sales', key, { first_name: 'Jana', last_name: 'Malá', email: 'jana.mala@example.cz', phone: '+420601123456', owner_id: SALES })
    expect(res.statusCode).toBe(201)
    const row = await keyRow(key)
    expect(row).toMatchObject({ status_code: 201, response_body: null, resource_id: res.json().id, result_ids: null, problem_type: null })
    expect(JSON.stringify(row)).not.toMatch(/Jana|Malá|example\.cz|601123456/)
  })

  it('opakování po změně jiným uživatelem vrátí původní stav 201, aktuální verzi a ETag', async () => {
    const key = randomUUID()
    const first = await send('POST', '/v1/accounts', 'sales', key, { name: 'Beta a.s.', owner_id: SALES })
    expect(first.statusCode).toBe(201)
    const id = first.json().id
    expect((await send('PATCH', `/v1/accounts/${id}`, 'admin', null, { name: 'Beta Group a.s.' }, '"1"')).statusCode).toBe(200)
    const again = await send('POST', '/v1/accounts', 'sales', key, { name: 'Beta a.s.', owner_id: SALES })
    expect(again.statusCode).toBe(201)
    expect(again.headers['idempotent-replayed']).toBe('true')
    expect(again.headers.etag).toBe('"2"')
    expect(again.json()).toMatchObject({ id, name: 'Beta Group a.s.', version: 2 })
    expect(contract.validateSchema('Account', again.json())).toEqual([])
    expect(await t.db.selectFrom('core.accounts').select('id').where('name', 'like', 'Beta%').execute()).toHaveLength(1)
  })

  it('opakování po odebrání záznamu z rozsahu dat vrátí 404 s Idempotent-Replayed', async () => {
    const key = randomUUID()
    const payload = { name: 'Gama s.r.o.', owner_id: SALES }
    const id = (await send('POST', '/v1/accounts', 'sales', key, payload)).json().id
    expect((await send('PATCH', `/v1/accounts/${id}`, 'admin', null, { owner_id: SALES2 }, '"1"')).statusCode).toBe(200)
    const again = await send('POST', '/v1/accounts', 'sales', key, payload)
    expect(again.statusCode).toBe(404)
    expect(again.headers['idempotent-replayed']).toBe('true')
    expect(again.headers['content-type']).toContain('application/problem+json')
    expect(contract.validateSchema('Problem', again.json())).toEqual([])
  })

  it('jiný požadavek pod stejným klíčem dál vrací 422 a klíč bez Idempotency-Key v kontraktu se nepoužije', async () => {
    const key = randomUUID()
    await send('POST', '/v1/accounts', 'sales', key, { name: 'Delta', owner_id: SALES })
    expect((await send('POST', '/v1/accounts', 'sales', key, { name: 'Jiná', owner_id: SALES })).statusCode).toBe(422)
    const id = (await send('POST', '/v1/accounts', 'sales', randomUUID(), { name: 'Epsilon', owner_id: SALES })).json().id
    const patchKey = randomUUID()
    expect((await send('PATCH', `/v1/accounts/${id}`, 'sales', patchKey, { name: 'Epsilon 2' }, '"1"')).statusCode).toBe(200)
    expect(await t.db.selectFrom('platform.idempotency_keys').select('key').where('key', '=', patchKey).execute()).toEqual([])
  })

  it('createLead a convertLead opakováním vrátí stejné identifikátory jako první odpověď', async () => {
    const leadKey = randomUUID()
    const leadBody = { first_name: 'Eva', last_name: 'Nová', email: `${randomUUID()}@lead.cz`, company_name: `Lead ${randomUUID()}`, source: 'web', owner_id: SALES }
    const created = await send('POST', '/v1/leads', 'sales', leadKey, leadBody)
    expect(created.statusCode).toBe(201)
    const replayedLead = await send('POST', '/v1/leads', 'sales', leadKey, leadBody)
    expect(replayedLead.statusCode).toBe(201)
    // Opakování čte aktuální stav detailem leadu, který navíc nese access (ADR-142, ADR-175). Jinak je odpověď stejná.
    const { access, ...replayedBody } = replayedLead.json().lead
    expect(access).toBe('scope')
    expect({ ...replayedLead.json(), lead: replayedBody }).toEqual(created.json())
    const lead = created.json().lead
    expect((await send('POST', `/v1/leads/${lead.id}/status`, 'sales', randomUUID(), { status: 'qualified' }, '"1"')).statusCode).toBe(200)

    const convKey = randomUUID()
    const first = await send('POST', `/v1/leads/${lead.id}/convert`, 'sales', convKey, { deal_amount: czk('1000.00'), pipeline_id: pipelineId }, '"2"')
    expect(first.statusCode).toBe(200)
    const again = await send('POST', `/v1/leads/${lead.id}/convert`, 'sales', convKey, { deal_amount: czk('1000.00'), pipeline_id: pipelineId }, '"2"')
    expect(again.statusCode).toBe(200)
    expect(again.headers['idempotent-replayed']).toBe('true')
    const { lead: l1, ...ids1 } = first.json()
    const { lead: l2, ...ids2 } = again.json()
    expect(ids2).toEqual(ids1)
    expect(l2).toMatchObject({ id: l1.id, status: 'converted', version: l1.version })
    const row = await keyRow(convKey)
    expect(row.result_ids).toEqual(ids1)
    expect(JSON.stringify(row)).not.toMatch(/Eva|Nová|lead\.cz/)
  })

  it('opakování operace s vlastním čtením modulu: pohled a označení všech oznámení', async () => {
    const key = randomUUID()
    const body = { entity_type: 'account', name: 'Moje firmy', visibility: 'private' }
    const view = await send('POST', '/v1/views', 'sales', key, body)
    expect(view.statusCode).toBe(201)
    expect((await send('POST', `/v1/views/${view.json().id}/archive`, 'sales', randomUUID(), undefined, '"1"')).statusCode).toBe(200)
    const again = await send('POST', '/v1/views', 'sales', key, body)
    expect(again.statusCode).toBe(201)
    expect(again.json()).toMatchObject({ id: view.json().id, status: 'archived', version: 2 })
    // Cizí uživatel klíč nesdílí, klíč platí pro uživatele a operaci.
    expect((await send('POST', '/v1/views', 'sales2', key, body)).json().id).not.toBe(view.json().id)

    const readKey = randomUUID()
    const read = await send('POST', '/v1/notifications/read-all', 'sales', readKey)
    expect(read.statusCode).toBe(200)
    const readAgain = await send('POST', '/v1/notifications/read-all', 'sales', readKey)
    expect(readAgain.json()).toEqual(read.json())
    expect(readAgain.headers['idempotent-replayed']).toBe('true')
  })

  it('vlastní čtení modulů hlídá rozsah dat: aktivita, vazba záznamů, důvod, jazyk a náhled e-mailů', async () => {
    const accountId = (await send('POST', '/v1/accounts', 'sales', randomUUID(), { name: 'Aktivity', owner_id: SALES })).json().id
    const actKey = randomUUID()
    const actBody = { kind: 'call', occurred_at: '2026-12-01T10:00:00Z', subject: 'Hovor s paní Malou', account_id: accountId }
    const act = await send('POST', '/v1/activities', 'sales', actKey, actBody)
    expect(act.statusCode).toBe(201)
    expect((await send('POST', '/v1/activities', 'sales', actKey, actBody)).json()).toEqual(act.json())

    // Vazby záznamů zakládá držitel crm:dedupe:decide, tedy manažer nad svými kontakty.
    const [a, b] = await Promise.all(['Prvni', 'Druha'].map(async (n) => (await send('POST', '/v1/contacts', 'manager', randomUUID(), { last_name: n, owner_id: MANAGER })).json().id))
    const linkKey = randomUUID()
    const linkBody = { entity_type: 'contact', record_ids: [a, b] }
    const link = await send('POST', '/v1/record-links', 'manager', linkKey, linkBody)
    expect(link.statusCode).toBe(201)
    expect((await send('POST', '/v1/record-links', 'manager', linkKey, linkBody)).json()).toEqual(link.json())
    // Jeden ze záznamů vazby přejde mimo rozsah dat, opakování vazbu neprozradí.
    expect((await send('PATCH', `/v1/contacts/${b}`, 'admin', null, { owner_id: SALES2 }, '"1"')).statusCode).toBe(200)
    const hidden = await send('POST', '/v1/record-links', 'manager', linkKey, linkBody)
    expect(hidden.statusCode).toBe(404)
    expect(hidden.headers['idempotent-replayed']).toBe('true')

    const codeKey = randomUUID()
    const codeBody = { list: 'deal_loss', code: 'cena_idem', label: 'Cena' }
    const code = await send('POST', '/v1/settings/reason-codes', 'admin', codeKey, codeBody)
    expect(code.statusCode).toBe(201)
    expect(await keyRow(codeKey)).toMatchObject({ resource_id: 'cena_idem', result_ids: { list: 'deal_loss' } })
    expect((await send('POST', '/v1/settings/reason-codes', 'admin', codeKey, codeBody)).json()).toEqual(code.json())

    const localeKey = randomUUID()
    const localeBody = { code: 'de-AT', name: 'Deutsch (Österreich)' }
    const locale = await send('POST', '/v1/settings/locales', 'admin', localeKey, localeBody)
    expect(locale.statusCode).toBe(201)
    expect((await send('POST', '/v1/settings/locales', 'admin', localeKey, localeBody)).json()).toEqual(locale.json())

    const mailKey = randomUUID()
    const mailBody = { scope_type: 'company', scope_id: null, manager_metadata_visible: true, reason: 'pilot' }
    const mail = await send('POST', '/v1/settings/mail-visibility', 'admin', mailKey, mailBody)
    expect(mail.statusCode).toBe(200)
    const mailAgain = await send('POST', '/v1/settings/mail-visibility', 'admin', mailKey, mailBody)
    expect(mailAgain.json()).toEqual(mail.json())
    expect(mailAgain.headers.etag).toBe(mail.headers.etag)
  })

  it('řádek starého podu s uloženým tělem se do vydání 2 vrátí beze změny', async () => {
    const key = randomUUID()
    const payload = { name: 'Stará', owner_id: SALES }
    const id = (await send('POST', '/v1/accounts', 'sales', key, payload)).json().id
    await sql`UPDATE platform.idempotency_keys SET response_body = ${JSON.stringify({ id, name: 'Stará', version: 1 })}::jsonb, resource_id = NULL WHERE key = ${key}`.execute(t.db)
    const again = await send('POST', '/v1/accounts', 'sales', key, payload)
    expect(again.statusCode).toBe(201)
    expect(again.json()).toEqual({ id, name: 'Stará', version: 1 })
  })

  describe.skipIf(!S3)('přílohy', () => {
    const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
    let contactId: string
    beforeAll(async () => {
      contactId = (await send('POST', '/v1/contacts', 'sales', randomUUID(), { last_name: 'Příloha', owner_id: SALES })).json().id
    })
    const init = (key: string, body: Buffer) =>
      send('POST', '/v1/attachments', 'sales', key, { parent_type: 'contact', parent_id: contactId, filename: 'Jana Malá.pdf', mime: 'application/pdf', size_bytes: body.length, sha256: sha(body) })

    it('opakované zahájení nahrání vydá novou URL pro tutéž verzi, po dokončení vrátí 409', async () => {
      const body = Buffer.from('obsah')
      const key = randomUUID()
      const first = await init(key, body)
      expect(first.statusCode).toBe(201)
      const again = await init(key, body)
      expect(again.statusCode).toBe(201)
      expect(again.headers['idempotent-replayed']).toBe('true')
      expect(contract.validateSchema('AttachmentUpload', again.json())).toEqual([])
      expect(again.json()).toMatchObject({ id: first.json().id, document_id: first.json().document_id, version: 1 })
      expect(await t.db.selectFrom('attachments.attachments').select('id').where('document_id', '=', first.json().document_id).execute()).toHaveLength(1)
      expect(JSON.stringify(await keyRow(key))).not.toContain('Malá')

      const u = again.json()
      await fetch(u.upload_url, { method: 'PUT', headers: u.upload_headers, body: new Uint8Array(body) })
      expect((await send('POST', `/v1/attachments/${u.id}/complete`, 'sales', randomUUID(), undefined, '"1"')).statusCode).toBe(200)
      const done = await init(key, body)
      expect(done.statusCode).toBe(409)
      expect(done.headers['idempotent-replayed']).toBe('true')
      expect(done.json().type).toMatch(/\/conflict$/)
    })

    it('opakování odmítnutého nahrání vrátí 422 se stejným typem v aktuálním jazyce', async () => {
      const u = (await init(randomUUID(), Buffer.from('nikdy nenahráno'))).json()
      const key = randomUUID()
      const rejected = await send('POST', `/v1/attachments/${u.id}/complete`, 'sales', key, undefined, '"1"')
      expect(rejected.statusCode).toBe(422)
      expect(await keyRow(key)).toMatchObject({ problem_type: 'upload-mismatch', problem_key: 'api.attachments.upload_mismatch', response_body: null })
      const again = await send('POST', `/v1/attachments/${u.id}/complete`, 'sales', key, undefined, '"1"')
      expect(again.statusCode).toBe(422)
      expect(again.headers['idempotent-replayed']).toBe('true')
      expect(again.json()).toMatchObject({ type: rejected.json().type, title: rejected.json().title, detail: rejected.json().detail })
    })
  })
})
