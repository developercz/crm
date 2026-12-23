import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ROOT, contract, createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const S3 = process.env.TEST_S3_ENDPOINT
const OWNER = randomUUID()
const LAWYER = randomUUID()
const czk = (amount: string) => ({ amount, currency: 'CZK' })
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')

// Pilotní definice právní kontroly bez fáze podpisu z provozní dokumentace (ADR-144, docs/provoz/docusign-pilot.md).
const PILOT = JSON.parse(readFileSync(resolve(ROOT, 'docs/provoz/definice/pravni-kontrola-pilot.json'), 'utf8'))
const DEFAULT_SIGNATURE_STAGE = '7d1e0000-0000-4000-8000-000000000202'

type Stage = { id: string; name: string; completion: string; terminal_outcome: string }

async function setup(opts: { docusignEnabled?: boolean } = {}) {
  const t = await createTestApp(DATABASE_URL!, opts)
  const auth: Record<string, string> = {
    owner: `Bearer ${await t.token(OWNER, ['sales'])}`,
    lawyer: `Bearer ${await t.token(LAWYER, ['sales'])}`,
    admin: `Bearer ${await t.token(randomUUID(), ['admin'])}`,
  }
  const req = (method: string, url: string, who: string, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(method === 'POST' && !url.endsWith('/download') ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })
  for (const who of ['owner', 'lawyer', 'admin']) await req('GET', '/v1/users/me', who)
  const accountId = (await req('POST', '/v1/accounts', 'owner', { name: 'Smluvní a.s.', owner_id: OWNER })).json().id
  const pipeline = (
    await req('POST', '/v1/pipelines', 'admin', {
      name: 'S právní kontrolou',
      stages: [
        { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
        { name: 'Smlouva', probability: 0.9, forecast_category: 'commit', order: 20, gates: [{ process_type: 'legal_review', required_outcome: 'completed' }] },
        { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 30, is_won: true },
        { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 40, is_lost: true },
      ],
    })
  ).json() as { id: string; stages: { id: string; name: string }[] }
  const stage = (name: string) => pipeline.stages.find((s) => s.name === name)!.id
  const newDeal = async () => (await req('POST', '/v1/deals', 'owner', { name: `D ${randomUUID()}`, account_id: accountId, pipeline_id: pipeline.id, stage_id: stage('Kvalifikace'), amount: czk('1000.00'), owner_id: OWNER })).json()
  const upload = async (parentId: string, complete = true) => {
    const body = Buffer.from(`Smlouva ${randomUUID()}`)
    const u = (await req('POST', '/v1/attachments', 'owner', { parent_type: 'deal', parent_id: parentId, filename: 'smlouva.pdf', mime: 'application/pdf', size_bytes: body.length, sha256: sha(body) })).json()
    await fetch(u.upload_url, { method: 'PUT', headers: u.upload_headers, body: new Uint8Array(body) })
    if (complete) expect((await req('POST', `/v1/attachments/${u.id}/complete`, 'owner', undefined, '"1"')).statusCode).toBe(200)
    return u.id as string
  }
  const legal = async () => ((await req('GET', '/v1/process-definitions', 'admin')).json().items as { id: string; type: string; version: number; stages: Stage[] }[]).find((d) => d.type === 'legal_review')!
  const start = (dealId: string, extra: object = {}) => req('POST', '/v1/processes', 'owner', { type: 'legal_review', parent_type: 'deal', parent_id: dealId, ...extra })
  return { t, req, stage, newDeal, upload, legal, start }
}

describe.skipIf(!DATABASE_URL || !S3)('právní kontrola bez konektoru DocuSign (ADR-63, ADR-144)', () => {
  let s: Awaited<ReturnType<typeof setup>>
  beforeAll(async () => {
    s = await setup()
  })
  afterAll(async () => {
    await s?.t.close()
  })

  it('výchozí definice s fází podpisu se bez konektoru nespustí a novou s podpisem nejde uložit', async () => {
    const deal = await s.newDeal()
    const r = await s.start(deal.id, { attachment_id: await s.upload(deal.id) })
    expect(r.statusCode).toBe(409)
    expect(r.json().detail).toBe('Definice právní kontroly má fázi podpisu, ale konektor DocuSign v tomto nasazení není zapnutý. Admin nastaví definici bez fáze podpisu')
    const def = await s.legal()
    const put = await s.req('PUT', `/v1/process-definitions/${def.id}`, 'admin', { name: 'Právní kontrola', attachable_to: ['deal'], stages: def.stages }, `"${def.version}"`)
    expect(put.statusCode).toBe(422)
    expect(put.json().errors).toEqual([{ field: 'stages', message: expect.stringContaining('DocuSign') }])
  })

  it('pilotní definice bez podpisu projde kontraktem a uloží se jako nová verze', async () => {
    expect(contract.validateSchema('ProcessDefinitionWrite', PILOT)).toEqual([])
    const def = await s.legal()
    // Definice se ukládá beze změny, pevného řešitele nemá žádná fáze.
    const put = await s.req('PUT', `/v1/process-definitions/${def.id}`, 'admin', PILOT, `"${def.version}"`)
    expect(put.statusCode).toBe(200)
    expect(put.json().stages.map((x: Stage) => [x.name, x.completion, x.terminal_outcome])).toEqual([
      ['Posouzení', 'manual', 'none'],
      ['Podpis mimo CRM', 'manual', 'none'],
      ['Dokončeno', 'manual', 'completed'],
    ])
    // Posouzení i Podpis mimo CRM mají frontu role sales, podproces tak nezůstane bez řešitele.
    expect(put.json().stages.map((x: Stage & { assignee_role: string | null, assignee_user_id: string | null }) => [x.assignee_role, x.assignee_user_id])).toEqual([
      ['sales', null],
      ['sales', null],
      [null, null],
    ])
  })

  it('posuzovaná verze musí být dostupná příloha téhož obchodu', async () => {
    const deal = await s.newDeal()
    const other = await s.newDeal()
    const missing = await s.start(deal.id)
    expect(missing.statusCode).toBe(422)
    expect(missing.json().errors[0].field).toBe('attachment_id')
    expect((await s.start(deal.id, { attachment_id: await s.upload(other.id) })).json().errors[0].field).toBe('attachment_id')
    expect((await s.start(deal.id, { attachment_id: randomUUID() })).statusCode).toBe(422)
    expect((await s.start(deal.id, { attachment_id: await s.upload(deal.id, false) })).statusCode).toBe(422)
    const archived = await s.upload(deal.id)
    expect((await s.req('POST', `/v1/attachments/${archived}/archive`, 'owner', undefined, '"2"')).statusCode).toBe(200)
    expect((await s.start(deal.id, { attachment_id: archived })).statusCode).toBe(422)
  })

  it('s vypnutým modulem příloh se právní kontrola nespustí, předprodej ano (ADR-137)', async () => {
    const deal = await s.newDeal()
    const attachment = await s.upload(deal.id)
    const flag = (enabled: boolean, version?: number) => s.req('PUT', '/v1/settings/features/module.attachments', 'admin', { enabled, reason: 'test' }, version ? `"${version}"` : undefined)
    const off = await flag(false)
    expect(off.statusCode).toBe(200)
    const r = await s.start(deal.id, { attachment_id: attachment })
    expect(r.statusCode).toBe(409)
    expect(r.json().detail).toContain('příloh')
    expect((await s.req('POST', '/v1/processes', 'owner', { type: 'presales', parent_type: 'deal', parent_id: deal.id })).statusCode).toBe(201)
    expect((await flag(true, off.json().version)).statusCode).toBe(200)
  })

  it('brána legal_review projde až po fázi Dokončeno a posuzovanou verzi nejde archivovat', async () => {
    const deal = await s.newDeal()
    const attachment = await s.upload(deal.id)
    const blocked = await s.req('POST', `/v1/deals/${deal.id}/stage`, 'owner', { stage_id: s.stage('Smlouva') }, `"${deal.version}"`)
    expect(blocked.statusCode).toBe(409)
    const started = await s.start(deal.id, { attachment_id: attachment })
    expect(started.statusCode).toBe(201)
    const p = started.json()
    expect(contract.validateSchema('ProcessInstance', p)).toEqual([])
    // Posouzení jde do fronty role sales. Vlastník má roli sales taky, ale fronta má dalšího držitele, takže fáze má řešitele.
    expect(p).toMatchObject({ subject_attachment_id: attachment, assignee_id: null, assignee_role: 'sales', unassigned: false, stage_name: 'Posouzení', status: 'active' })
    expect((await s.req('POST', `/v1/attachments/${attachment}/archive`, 'owner', undefined, '"2"')).statusCode).toBe(409)
    const def = await s.legal()
    const [, offline, done] = def.stages
    // Člen fronty s rozsahem vlastních záznamů najde úkol ve frontě své role a jako přidělený řešitel vidí podproces,
    // obchod a posuzovanou smlouvu včetně stažení (ADR-92, ADR-99, ADR-115). Vlastníkovi fronta úkol neukáže (ADR-97).
    expect((await s.req('GET', '/v1/processes?queue=role', 'lawyer')).json().items.map((x: { id: string }) => x.id)).toContain(p.id)
    expect((await s.req('GET', '/v1/processes?queue=role', 'owner')).json().items.map((x: { id: string }) => x.id)).not.toContain(p.id)
    expect((await s.req('GET', `/v1/processes/${p.id}`, 'lawyer')).statusCode).toBe(200)
    expect((await s.req('GET', `/v1/deals/${deal.id}`, 'lawyer')).statusCode).toBe(200)
    const download = await s.req('POST', `/v1/attachments/${attachment}/download`, 'lawyer')
    expect(download.statusCode).toBe(200)
    expect((await fetch(download.json().download_url)).status).toBe(200)
    // Vlastník obchodu je z fronty vyloučený a Posouzení neposune (ADR-97).
    const byOwner = await s.req('POST', `/v1/processes/${p.id}/transition`, 'owner', { stage_id: offline!.id }, `"${p.version}"`)
    expect(byOwner.statusCode).toBe(403)
    const step1 = await s.req('POST', `/v1/processes/${p.id}/transition`, 'lawyer', { stage_id: offline!.id }, `"${p.version}"`)
    expect(step1.statusCode).toBe(200)
    // Podpis mimo CRM má frontu role sales stejně jako Posouzení. Posune ho opět člen fronty, který obchod nevlastní.
    expect(step1.json()).toMatchObject({ stage_name: 'Podpis mimo CRM', status: 'active', assignee_id: null, assignee_role: 'sales', unassigned: false, parent_owner_id: OWNER })
    expect((await s.req('POST', `/v1/processes/${p.id}/transition`, 'owner', { stage_id: done!.id }, `"${step1.json().version}"`)).statusCode).toBe(403)
    expect(contract.validateSchema('ProcessInstance', step1.json())).toEqual([])
    expect((await s.req('POST', `/v1/deals/${deal.id}/stage`, 'owner', { stage_id: s.stage('Smlouva') }, `"${deal.version}"`)).statusCode).toBe(409)
    const step2 = await s.req('POST', `/v1/processes/${p.id}/transition`, 'lawyer', { stage_id: done!.id }, `"${step1.json().version}"`)
    expect(step2.json().status).toBe('completed')
    // Výjimka rozsahu dat trvá jen po dobu přidělení (ADR-92). Příloha mimo rozsah se tváří jako neexistující.
    expect((await s.req('POST', `/v1/attachments/${attachment}/download`, 'lawyer')).statusCode).toBe(404)
    const moved = await s.req('POST', `/v1/deals/${deal.id}/stage`, 'owner', { stage_id: s.stage('Smlouva') }, `"${deal.version}"`)
    expect(moved.statusCode).toBe(200)
    const won = await s.req('POST', `/v1/deals/${deal.id}/stage`, 'owner', { stage_id: s.stage('Vyhráno'), closed_at: new Date().toISOString().slice(0, 10) }, `"${moved.json().version}"`)
    expect(won.json().status).toBe('won')
    // Ukončená právní kontrola už verzi nedrží.
    expect((await s.req('POST', `/v1/attachments/${attachment}/archive`, 'owner', undefined, '"2"')).statusCode).toBe(200)
  })
})

describe.skipIf(!DATABASE_URL || !S3)('právní kontrola se zapnutým konektorem DocuSign (ADR-63, ADR-144)', () => {
  let s: Awaited<ReturnType<typeof setup>>
  beforeAll(async () => {
    s = await setup({ docusignEnabled: true })
  })
  afterAll(async () => {
    await s?.t.close()
  })

  it('výchozí definice s fází podpisu se spustí a fázi podpisu nejde posunout ručně', async () => {
    const def = await s.legal()
    expect((await s.req('PUT', `/v1/process-definitions/${def.id}`, 'admin', { name: 'Právní kontrola', attachable_to: ['deal'], stages: def.stages }, `"${def.version}"`)).statusCode).toBe(200)
    const deal = await s.newDeal()
    const started = await s.start(deal.id, { attachment_id: await s.upload(deal.id), assignee_id: LAWYER })
    expect(started.statusCode).toBe(201)
    const p = started.json()
    const review = await s.req('POST', `/v1/processes/${p.id}/transition`, 'lawyer', { stage_id: DEFAULT_SIGNATURE_STAGE }, `"${p.version}"`)
    expect(review.json()).toMatchObject({ stage_id: DEFAULT_SIGNATURE_STAGE, status: 'active' })
    const done = (await s.legal()).stages.at(-1)!
    expect((await s.req('POST', `/v1/processes/${p.id}/transition`, 'lawyer', { stage_id: done.id }, `"${review.json().version}"`)).statusCode).toBe(409)
  })
})
