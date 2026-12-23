import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ROOT, contract, createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const S3 = process.env.TEST_S3_ENDPOINT
const OWNER = randomUUID()
const LAWYER = randomUUID()
const COLLEAGUE = randomUUID()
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
    // Posuzovatelka smluv má jen roli legal, kolega obchodník roli sales a obchod nevlastní (ADR-174).
    lawyer: `Bearer ${await t.token(LAWYER, ['legal'])}`,
    colleague: `Bearer ${await t.token(COLLEAGUE, ['sales'])}`,
    admin: `Bearer ${await t.token(randomUUID(), ['admin'])}`,
  }
  const req = (method: string, url: string, who: string, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(method === 'POST' && !url.endsWith('/download') ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })
  for (const who of ['owner', 'lawyer', 'colleague', 'admin']) await req('GET', '/v1/users/me', who)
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
    // Řešitelem právní kontroly smí být jen posuzovatel smluv (ADR-175).
    expect(put.json().resolver_roles).toEqual(['legal'])
    // Posouzení i Podpis mimo CRM mají frontu role legal, smlouvu tak po dobu kontroly vidí jen posuzovatelé (ADR-174).
    expect(put.json().stages.map((x: Stage & { assignee_role: string | null, assignee_user_id: string | null }) => [x.assignee_role, x.assignee_user_id])).toEqual([
      ['legal', null],
      ['legal', null],
      [null, null],
    ])
  })

  // Řešitel fáze s frontou role musí mít tuto roli. Obchodník s crm:processes:write řešitelem právní kontroly být nesmí,
  // posuzovatel smluv ano (ADR-175).
  it('řešitelem právní kontroly s frontou legal smí být jen držitel role legal', async () => {
    const deal = await s.newDeal()
    const attachment = await s.upload(deal.id)
    const byColleague = await s.start(deal.id, { attachment_id: attachment, assignee_id: COLLEAGUE })
    expect(byColleague.statusCode).toBe(422)
    expect(byColleague.json().errors[0].field).toBe('assignee_id')
    const started = await s.start(deal.id, { attachment_id: attachment, assignee_id: LAWYER })
    expect(started.statusCode).toBe(201)
    const p = started.json()
    expect(p).toMatchObject({ assignee_id: LAWYER, assignee_role: null })
    const toColleague = await s.req('POST', `/v1/processes/${p.id}/assignee`, 'admin', { assignee_id: COLLEAGUE, reason: 'kapacita' }, `"${p.version}"`)
    expect(toColleague.statusCode).toBe(422)
    expect(toColleague.json().errors[0].field).toBe('assignee_id')
    // Pevný řešitel fáze bez role legal se v definici odmítne.
    const def = await s.legal()
    const bad = { ...PILOT, stages: PILOT.stages.map((x: object, i: number) => (i === 0 ? { ...x, assignee_user_id: COLLEAGUE } : x)) }
    const put = await s.req('PUT', `/v1/process-definitions/${def.id}`, 'admin', bad, `"${def.version}"`)
    expect(put.statusCode).toBe(422)
    expect(put.json().errors.map((e: { field: string }) => e.field)).toContain('stages.0.assignee_user_id')
    expect((await s.req('POST', `/v1/processes/${p.id}/cancel`, 'owner', { reason: 'test' }, `"${p.version}"`)).statusCode).toBe(200)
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

  it('výchozí role legal má jen oprávnění pro frontu, z citlivých jen crm:processes:queue, a rozsah vlastních záznamů (ADR-174, ADR-175)', async () => {
    const roles = (await s.req('GET', '/v1/settings/roles', 'admin')).json().items as { role: string; permissions: string[]; is_default: boolean }[]
    const legal = roles.find((r) => r.role === 'legal')!
    expect(legal.is_default).toBe(true)
    expect([...legal.permissions].sort()).toEqual(['crm:attachments:read', 'crm:deals:read', 'crm:processes:queue', 'crm:processes:read', 'crm:processes:write', 'crm:users:read'])
    // Oprávnění fronty otevírá smlouvy všech kontrol ve frontě, proto je citlivé a nový držitel role vyvolá alert (ADR-175).
    const sensitive = [...contract.permissions].filter(([, d]) => d.sensitive).map(([p]) => p)
    expect(legal.permissions.filter((p) => sensitive.includes(p))).toEqual(['crm:processes:queue'])
    // Mimo podproces posuzovatelka žádný obchod nevidí a nic nezakládá. Firmy, leady a úkoly číst nesmí.
    const deal = await s.newDeal()
    expect((await s.req('GET', '/v1/deals', 'lawyer')).json().items).toEqual([])
    expect((await s.req('GET', `/v1/deals/${deal.id}`, 'lawyer')).statusCode).toBe(404)
    for (const url of ['/v1/accounts', '/v1/leads', '/v1/tasks']) expect((await s.req('GET', url, 'lawyer')).statusCode).toBe(403)
    expect((await s.req('POST', '/v1/deals', 'lawyer', { name: 'Cizí', account_id: deal.account_id, pipeline_id: deal.pipeline_id, stage_id: s.stage('Kvalifikace'), amount: czk('1.00'), owner_id: LAWYER })).statusCode).toBe(403)
    // Obchod mimo rozsah dat se při spuštění podprocesu tváří jako neexistující rodič (ADR-127).
    const foreign = await s.req('POST', '/v1/processes', 'lawyer', { type: 'presales', parent_type: 'deal', parent_id: deal.id })
    expect(foreign.statusCode).toBe(422)
    expect(foreign.json().errors[0].field).toBe('parent_id')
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
    // Posouzení jde do fronty role legal. Fronta má aktivní držitelku, která obchod nevlastní, takže fáze má řešitele.
    expect(p).toMatchObject({ subject_attachment_id: attachment, assignee_id: null, assignee_role: 'legal', unassigned: false, stage_name: 'Posouzení', status: 'active' })
    expect((await s.req('POST', `/v1/attachments/${attachment}/archive`, 'owner', undefined, '"2"')).statusCode).toBe(409)
    const def = await s.legal()
    const [, offline, done] = def.stages
    const queueItems = async (who: string) => (await s.req('GET', '/v1/processes?queue=role', who)).json().items as { id: string; access: string }[]
    const queue = async (who: string) => (await queueItems(who)).map((x) => x.id)
    // Členka fronty legal s rozsahem vlastních záznamů najde úkol ve frontě své role a vidí podproces, obchod
    // a posuzovanou smlouvu včetně stažení (ADR-92, ADR-99, ADR-115). Seznam obchodů výjimku nemá a zůstává prázdný.
    expect(await queue('lawyer')).toContain(p.id)
    expect((await s.req('GET', `/v1/processes/${p.id}`, 'lawyer')).statusCode).toBe(200)
    const viaQueue = await s.req('GET', `/v1/deals/${deal.id}`, 'lawyer')
    expect(viaQueue.statusCode).toBe(200)
    // Odpověď říká, že obchod je vidět jen výjimkou řešitele, vlastník ho vidí v rozsahu dat (ADR-175).
    expect(viaQueue.json().access).toBe('resolver')
    expect(contract.validateSchema('Deal', viaQueue.json())).toEqual([])
    expect((await s.req('GET', `/v1/deals/${deal.id}`, 'owner')).json().access).toBe('scope')
    expect((await s.req('GET', `/v1/processes/${p.id}`, 'lawyer')).json().access).toBe('resolver')
    expect((await s.req('GET', `/v1/processes/${p.id}`, 'owner')).json().access).toBe('scope')
    expect((await queueItems('lawyer')).find((x) => x.id === p.id)?.access).toBe('resolver')
    expect((await s.req('GET', `/v1/attachments/${attachment}`, 'lawyer')).statusCode).toBe(200)
    const download = await s.req('POST', `/v1/attachments/${attachment}/download`, 'lawyer')
    expect(download.statusCode).toBe(200)
    expect((await fetch(download.json().download_url)).status).toBe(200)
    expect((await s.req('GET', '/v1/deals', 'lawyer')).json().items).toEqual([])
    // Výjimka platí jen pro detail obchodu a posuzovanou přílohu, ne pro jiné podzdroje (ADR-99).
    expect((await s.req('GET', `/v1/deals/${deal.id}/history`, 'lawyer')).statusCode).toBe(404)
    expect((await s.req('GET', `/v1/deals/${deal.id}/gates`, 'lawyer')).statusCode).toBe(404)
    expect((await s.req('GET', `/v1/processes?parent_type=deal&parent_id=${deal.id}`, 'lawyer')).json().items).toEqual([])
    expect((await s.req('GET', `/v1/attachments?parent_type=deal&parent_id=${deal.id}`, 'lawyer')).json().items).toEqual([])
    // Obchodník s rolí sales, který obchod nevlastní, úkol ve frontě nemá a podproces, obchod ani smlouvu nevidí.
    // Neviditelný záznam se tváří jako neexistující. Posun podprocesu neprojde, protože kolega není řešitelem.
    // Fronta role vyžaduje citlivé crm:processes:queue, které role sales nemá (ADR-175).
    expect((await s.req('GET', '/v1/processes?queue=role', 'colleague')).statusCode).toBe(403)
    expect((await s.req('GET', `/v1/processes/${p.id}`, 'colleague')).statusCode).toBe(404)
    expect((await s.req('GET', `/v1/deals/${deal.id}`, 'colleague')).statusCode).toBe(404)
    expect((await s.req('GET', `/v1/attachments/${attachment}`, 'colleague')).statusCode).toBe(404)
    expect((await s.req('POST', `/v1/attachments/${attachment}/download`, 'colleague')).statusCode).toBe(404)
    expect([403, 404]).toContain((await s.req('POST', `/v1/processes/${p.id}/transition`, 'colleague', { stage_id: offline!.id }, `"${p.version}"`)).statusCode)
    // Vlastník obchodu roli legal nemá, úkol ve frontě nevidí a Posouzení neposune (ADR-97).
    expect((await s.req('GET', '/v1/processes?queue=role', 'owner')).statusCode).toBe(403)
    const byOwner = await s.req('POST', `/v1/processes/${p.id}/transition`, 'owner', { stage_id: offline!.id }, `"${p.version}"`)
    expect(byOwner.statusCode).toBe(403)
    const step1 = await s.req('POST', `/v1/processes/${p.id}/transition`, 'lawyer', { stage_id: offline!.id }, `"${p.version}"`)
    expect(step1.statusCode).toBe(200)
    // Podpis mimo CRM má frontu role legal stejně jako Posouzení, platí v něm stejná výjimka z rozsahu dat.
    expect(step1.json()).toMatchObject({ stage_name: 'Podpis mimo CRM', status: 'active', assignee_id: null, assignee_role: 'legal', unassigned: false, parent_owner_id: OWNER, access: 'resolver' })
    expect(await queue('lawyer')).toContain(p.id)
    expect((await s.req('GET', `/v1/deals/${deal.id}`, 'lawyer')).statusCode).toBe(200)
    expect((await s.req('GET', `/v1/deals/${deal.id}`, 'colleague')).statusCode).toBe(404)
    expect((await s.req('POST', `/v1/processes/${p.id}/transition`, 'owner', { stage_id: done!.id }, `"${step1.json().version}"`)).statusCode).toBe(403)
    expect(contract.validateSchema('ProcessInstance', step1.json())).toEqual([])
    expect((await s.req('POST', `/v1/deals/${deal.id}/stage`, 'owner', { stage_id: s.stage('Smlouva') }, `"${deal.version}"`)).statusCode).toBe(409)
    const step2 = await s.req('POST', `/v1/processes/${p.id}/transition`, 'lawyer', { stage_id: done!.id }, `"${step1.json().version}"`)
    expect(step2.json().status).toBe('completed')
    // Dokončením posuzovatelka přístup ztratila. Odpověď to řekne, aby klient podproces ani obchod znovu nenačítal (ADR-175).
    expect(step2.json().access).toBe('none')
    expect(contract.validateSchema('ProcessInstance', step2.json())).toEqual([])
    // Výjimka rozsahu dat trvá jen po dobu přidělení (ADR-92). Po dokončení posuzovatelka nevidí podproces, obchod
    // ani smlouvu a záznamy mimo rozsah se tváří jako neexistující.
    expect(await queue('lawyer')).not.toContain(p.id)
    expect((await s.req('GET', `/v1/processes/${p.id}`, 'lawyer')).statusCode).toBe(404)
    expect((await s.req('GET', `/v1/deals/${deal.id}`, 'lawyer')).statusCode).toBe(404)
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
