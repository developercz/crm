import { randomUUID } from 'node:crypto'
import { inflateRawSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { contract, createTestApp, type TestApp } from './helpers.js'
import { periodRange } from '../src/modules/reports/evaluate.js'
import { csvText, excelDateFormat, sheetName, toCsv, toXlsx } from '../src/modules/reports/export-file.js'
import { contentDisposition } from '../src/modules/reports/export.js'
import { exportAdmission } from '../src/modules/reports/admission.js'
import type { AnalyticsDb } from '../src/platform/modules.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const A = randomUUID()
const B = randomUUID()
const C = randomUUID()
const M = randomUUID()
const ADMIN = randomUUID()
const ADMIN2 = randomUUID()
const RO = randomUUID()
const BI = randomUUID()

const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Prague' }).format(new Date())
const at = (day: string) => `${day}T10:00:00Z`

// Čtení archivu ZIP z odpovědi exportu XLSX: centrální adresář a obsah souborů.
function unzip(buf: Buffer): Map<string, string> {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  const count = buf.readUInt16LE(end + 10)
  let p = buf.readUInt32LE(end + 16)
  const out = new Map<string, string>()
  for (let i = 0; i < count; i++) {
    expect(buf.readUInt32LE(p)).toBe(0x02014b50)
    const size = buf.readUInt32LE(p + 20)
    const nameLen = buf.readUInt16LE(p + 28)
    const offset = buf.readUInt32LE(p + 42)
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8')
    const localName = buf.readUInt16LE(offset + 26)
    const extra = buf.readUInt16LE(offset + 28)
    const data = buf.subarray(offset + 30 + localName + extra, offset + 30 + localName + extra + size)
    out.set(name, inflateRawSync(data).toString('utf8'))
    p += 46 + nameLen
  }
  return out
}

describe('zápis CSV a XLSX (ADR-193)', () => {
  it('CSV je RFC 4180 s BOM a text začínající znakem vzorce dostane apostrof, čísla ne', () => {
    for (const v of ['=SUM(A1)', '+1', '-1+1', '@cmd', '\tx', '\rx']) expect(csvText(v)).toBe(`'${v}`)
    expect(csvText('Firma')).toBe('Firma')
    const out = toCsv({ sheetName: 'x', header: ['Název', 'Částka', 'Den', 'Okamžik', 'Ano'], rows: [[{ t: 'text', v: '=HYPERLINK("x")' }, { t: 'number', v: '-12.50', fmt: 'money' }, { t: 'date', v: '2026-12-26' }, { t: 'datetime', v: '2026-12-26T10:00:00.000Z' }, { t: 'bool', v: true }], [{ t: 'text', v: 'a,b\r\nc' }, null, null, null, null]] }).toString('utf8')
    expect(out.startsWith('\ufeff')).toBe(true)
    expect(out).toBe('\ufeffNázev,Částka,Den,Okamžik,Ano\r\n"\'=HYPERLINK(""x"")",-12.50,2026-12-26,2026-12-26T10:00:00.000Z,true\r\n"a,b\r\nc",,,,\r\n')
  })

  it('XLSX má typované buňky, text jako inline řetězec bez vzorců a formát data podle jazyka', async () => {
    expect(excelDateFormat('cs-CZ', false)).toBe('d". "m". "yyyy')
    expect(excelDateFormat('cs-CZ', true)).toBe('d". "m". "yyyy" "h":"mm')
    expect(excelDateFormat('en-US', false)).toBe('m"/"d"/"yyyy')
    expect(sheetName('Obchody: [Q4]/2026 a ještě dlouhý název listu')).toBe('Obchody   Q4  2026 a ještě dlou')
    const files = unzip(
      await toXlsx(
        { sheetName: 'Obchody', header: ['Název', 'Počet', 'Den', 'Okamžik', 'Ano'], rows: [[{ t: 'text', v: '=1+1 <b>' }, { t: 'number', v: '3', fmt: 'integer' }, { t: 'date', v: '2026-12-26' }, { t: 'datetime', v: '2026-06-30T22:30:00Z' }, { t: 'bool', v: false }]] },
        { locale: 'cs-CZ', timeZone: 'Europe/Prague' },
      ),
    )
    expect([...files.keys()].sort()).toEqual(['[Content_Types].xml', '_rels/.rels', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml'])
    const sheet = files.get('xl/worksheets/sheet1.xml')!
    expect(sheet).toContain('<c r="A2" t="inlineStr"><is><t xml:space="preserve">=1+1 &lt;b&gt;</t></is></c>')
    expect(sheet).not.toContain('<f>')
    expect(sheet).toContain('<c r="B2" s="1"><v>3</v></c>')
    // 26. 12. 2026 je den 46382 od 30. 12. 1899. Okamžik 30. 6. 22:30 UTC je 1. 7. 0:30 v Praze.
    expect(sheet).toContain('<c r="C2" s="4"><v>46382</v></c>')
    expect(sheet).toMatch(/<c r="D2" s="5"><v>46204\.0208333/)
    expect(sheet).toContain('<c r="E2" t="b"><v>0</v></c>')
    expect(files.get('xl/styles.xml')).toContain('formatCode="d&quot;. &quot;m&quot;. &quot;yyyy"')
  })

  it('v podu běží nejvýš jeden export naráz, další čeká a po vypršení dostane 429', async () => {
    const order: string[] = []
    const report = async () => () => void order.push('report-uvolněn')
    const admit = exportAdmission(report)
    const analytics = { poolMax: 3, replica: false } as unknown as AnalyticsDb
    const input = (userId: string, wait: number) => ({ userId, analytics, policies: { get: async () => wait } as never, metrics: null })
    const first = await admit(input('u1', 1000))
    let second: (() => void) | null = null
    const pending = admit(input('u2', 1000)).then((r) => (second = r))
    await new Promise((r) => setTimeout(r, 20))
    expect(second).toBeNull()
    first()
    await pending
    expect(second).not.toBeNull()
    await expect(admit(input('u3', 50))).rejects.toMatchObject({ status: 429 })
    second!()
    expect(order).toEqual(['report-uvolněn', 'report-uvolněn'])
  })

  it('název souboru má ASCII náhradu a plný název v UTF-8', () => {
    expect(contentDisposition('Obchody "Q4"/čtvrtletí', '2026-12-26', 'xlsx')).toBe(`attachment; filename="Obchody _Q4__ctvrtleti-2026-12-26.xlsx"; filename*=UTF-8''${encodeURIComponent('Obchody _Q4__čtvrtletí-2026-12-26.xlsx')}`)
  })
})

// Export, sdílení, předání vlastnictví a pevné období (ADR-193 až ADR-195).
describe.skipIf(!DATABASE_URL)('export, sdílení a předání reportů (ADR-193 až ADR-195)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  let team1: string
  let team2: string
  let pipeline: { id: string; stages: { id: string; name: string }[] }
  const acc: Record<string, string> = {}
  const rep: Record<string, string> = {}
  let contactA: string
  const thisMonth = periodRange(today(), 'month', 0)

  const req = (method: string, url: string, who: string, payload?: object, headers: Record<string, string> = {}) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(method === 'POST' && !/\/(run|preview|export)$/.test(url) ? { 'idempotency-key': randomUUID() } : {}), ...headers },
      ...(payload ? { payload } : {}),
    })
  const saveReport = async (who: string, name: string, definition: object, visibility = 'company', team?: string) => {
    const res = await req('POST', '/v1/reports', who, { name, visibility, ...(team ? { team_id: team } : {}), definition })
    expect(res.statusCode, res.body).toBe(201)
    return res.json().id as string
  }
  const exportOf = (who: string, id: string, format: 'csv' | 'xlsx', filters?: object[]) => req('POST', `/v1/reports/${id}/export`, who, { format, ...(filters ? { filters } : {}) })
  const csvRows = (body: string) => body.replace(/^\ufeff/, '').trimEnd().split('\r\n')
  const setPolicies = async (values: Record<string, unknown>) => {
    const current = await req('GET', '/v1/settings/policies', 'admin')
    const res = await req('PATCH', '/v1/settings/policies', 'admin', { values, reason: 'test exportu' }, { 'if-match': current.headers.etag as string })
    expect(res.statusCode, res.body).toBe(200)
  }
  const audits = (actor: string, action: string) => t.db.selectFrom('platform.audit_events').select(['changed_fields', 'entity_id', 'outcome']).where('actor_id', '=', actor).where('action', '=', action).orderBy('occurred_at').execute()
  const insertDeal = async (owner: string, account: string, name: string, amount: string, createdAt: string, contact: string | null = null) => {
    await t.db
      .insertInto('deals.deals')
      .values({ id: randomUUID(), name, account_id: account, primary_contact_id: contact, pipeline_id: pipeline.id, stage_id: pipeline.stages[0]!.id, currency: 'CZK', amount, probability: '0.1', forecast_category: 'pipeline', owner_id: owner, created_at: createdAt, updated_at: new Date(), version: 1 } as never)
      .execute()
  }
  const DEALS = { entity: 'deal', kind: 'tabular', columns: ['name', 'amount', 'owner_id', 'created_at', 'on_hold', 'status'], sort: [{ field: 'name', direction: 'asc' }] }

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    const roles: [string, string, string[]][] = [
      ['a', A, ['sales']],
      ['b', B, ['sales']],
      ['c', C, ['sales']],
      ['m', M, ['manager']],
      ['admin', ADMIN, ['admin']],
      ['admin2', ADMIN2, ['admin']],
      ['ro', RO, ['readonly']],
      ['bi', BI, ['bi']],
    ]
    for (const [who, id, r] of roles) auth[who] = await t.signIn(id, r as never, { name: `Uživatel ${who}` })
    team1 = (await req('POST', '/v1/org/teams', 'admin', { name: `Tým 1 ${randomUUID()}` })).json().id
    team2 = (await req('POST', '/v1/org/teams', 'admin', { name: `Tým 2 ${randomUUID()}` })).json().id
    for (const [user, team, manager] of [[A, team1, M], [B, team1, M], [M, team1, null], [C, team2, null]] as const) {
      const res = await req('POST', '/v1/org/assignments', 'admin', { user_id: user, team_id: team, ...(manager ? { manager_id: manager } : {}), valid_from: '2020-01-01', reason: 'nástup' })
      expect(res.statusCode, res.body).toBe(201)
    }
    pipeline = (await req('POST', '/v1/pipelines', 'admin', { name: `Export ${randomUUID()}`, stages: [{ name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 }, { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 20, is_won: true }, { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 30, is_lost: true }] })).json()
    for (const [key, owner] of [['a', A], ['b', B], ['c', C]] as const) acc[key] = (await req('POST', '/v1/accounts', key, { name: `Firma ${key}`, owner_id: owner })).json().id
    contactA = (await req('POST', '/v1/contacts', 'a', { first_name: 'Jana', last_name: 'Nováková', account_id: acc.a, owner_id: A })).json().id
    await insertDeal(A, acc.a!, '=HYPERLINK("http://zlo")', '100.50', at(thisMonth.from), contactA)
    await insertDeal(A, acc.a!, 'Obchod, s čárkou', '-20.00', '2020-01-15T10:00:00Z')
    await insertDeal(B, acc.b!, 'Obchod B', '300.00', at(thisMonth.from))
    await insertDeal(C, acc.c!, 'Obchod C', '400.00', at(thisMonth.from))
    rep.deals = await saveReport('admin', 'Obchody', DEALS)
    rep.byOwner = await saveReport('admin', 'Obchody podle vlastníka', { entity: 'deal', kind: 'summary', groupings: [{ field: 'owner_id' }], aggregates: [{ function: 'count' }, { function: 'sum', field: 'amount' }] })
    rep.contacts = await saveReport('admin', 'Kontakty', { entity: 'contact', kind: 'tabular', columns: ['last_name', 'status'] })
    rep.dealContacts = await saveReport('admin', 'Obchody s kontaktem', { entity: 'deal', kind: 'tabular', columns: ['name', 'primary_contact_id'] })
    rep.metric = await saveReport('admin', 'Počet obchodů', { entity: 'deal', kind: 'summary', aggregates: [{ function: 'count' }], display: { type: 'metric', compare: 'previous_period' } })
  })
  afterAll(async () => {
    await t?.close()
  })

  describe('export (ADR-193)', () => {
    it('CSV v rozsahu dat exportujícího s bezpečným textem a strojovými hodnotami', async () => {
      const res = await exportOf('a', rep.deals!, 'csv')
      expect(res.statusCode, res.body).toBe(200)
      expect(res.headers['content-type']).toBe('text/csv; charset=utf-8')
      expect(res.headers['cache-control']).toBe('no-store')
      expect(res.headers['content-disposition']).toContain(`filename*=UTF-8''Obchody-${today()}.csv`)
      expect(res.headers['x-report-row-count']).toBe('2')
      const rows = csvRows(res.body)
      expect(rows[0]).toBe('Název,Částka,Částka (měna),Vlastník,Vytvořeno,Pozastaveno,Stav')
      // Text se vzorcem dostane apostrof, záporná částka zůstane číslem, okamžik je v UTC a výčet přeložený.
      expect(rows[1]).toBe(`"'=HYPERLINK(""http://zlo"")",100.50,CZK,Uživatel a,${new Date(at(thisMonth.from)).toISOString()},false,Otevřený`)
      expect(rows[2]).toBe('"Obchod, s čárkou",-20.00,CZK,Uživatel a,2020-01-15T10:00:00.000Z,false,Otevřený')
      // Vedoucí týmu vidí i obchod B, obchod C cizího týmu nikdo z týmu neuvidí.
      const m = csvRows((await exportOf('m', rep.deals!, 'csv')).body)
      expect(m).toHaveLength(4)
      expect(m.join()).not.toContain('Obchod C')
    })

    it('XLSX je sešit s typovanými buňkami a formátem podle jazyka exportujícího', async () => {
      const res = await exportOf('m', rep.byOwner!, 'xlsx')
      expect(res.statusCode, res.body).toBe(200)
      expect(res.headers['content-type']).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      const files = unzip(res.rawPayload)
      expect(files.get('xl/workbook.xml')).toContain('<sheet name="Obchody podle vlastníka"')
      const sheet = files.get('xl/worksheets/sheet1.xml')!
      expect(sheet).toContain('<t xml:space="preserve">Vlastník</t>')
      expect(sheet).toContain('<t xml:space="preserve">Součet: Částka (měna)</t>')
      // Řádky A a B: počet jako celé číslo, součet jako částka a měna jako text.
      expect(sheet).toMatch(/<c r="B(\d)" s="1"><v>2<\/v><\/c><c r="C\1" s="3"><v>80.50<\/v><\/c><c r="D\1" t="inlineStr"><is><t xml:space="preserve">CZK<\/t>/)
      expect(res.headers['x-report-row-count']).toBe('2')
    })

    it('audit report.exported nese formát, počet řádků a názvy polí bez hodnot', async () => {
      const rows = await audits(A, 'report.exported')
      expect(rows.at(-1)).toMatchObject({ entity_id: rep.deals, outcome: 'success' })
      expect(rows.at(-1)!.changed_fields).toEqual(['entity:deal', 'format:csv', 'rows:2', 'personal:false', 'amount', 'created_at', 'name', 'on_hold', 'owner_id', 'status'])
      expect(JSON.stringify(rows)).not.toContain('HYPERLINK')
      expect(await audits(A, 'report.run')).toHaveLength(0)
    })

    it('bez crm:reports:export 403 s auditem, osobní údaje jen s citlivým crm:reports:export_personal', async () => {
      const ro = await exportOf('ro', rep.deals!, 'csv')
      expect(ro.statusCode).toBe(403)
      expect((await audits(RO, 'permission.denied')).at(-1)!.changed_fields).toContain('crm:reports:export')
      for (const id of [rep.contacts!, rep.dealContacts!]) {
        const res = await exportOf('m', id, 'xlsx')
        expect(res.statusCode, res.body).toBe(403)
        expect(res.json().missing_permissions ?? res.body).toContain('crm:reports:export_personal')
      }
      expect((await audits(M, 'permission.denied')).at(-1)!.changed_fields).toContain('crm:reports:export_personal')
      const admin = await exportOf('admin', rep.dealContacts!, 'csv')
      expect(admin.statusCode, admin.body).toBe(200)
      expect(admin.body).toContain('Jana Nováková')
      expect((await audits(ADMIN, 'report.exported')).at(-1)!.changed_fields).toContain('personal:true')
      expect(contract.permissions.get('crm:reports:export_personal')).toMatchObject({ sensitive: true })
      expect(contract.permissions.get('crm:reports:export')).toMatchObject({ sensitive: false })
    })

    it('výsledek nad strop exportu odmítne 422 export-row-limit místo zkráceného souboru', async () => {
      const rows = Array.from({ length: 1001 }, (_, i) => ({ id: randomUUID(), name: `Hromada ${i}`, account_id: acc.c, pipeline_id: pipeline.id, stage_id: pipeline.stages[0]!.id, currency: 'CZK', amount: '1.00', probability: '0.1', forecast_category: 'pipeline', owner_id: C, created_at: '2021-01-01T10:00:00Z', updated_at: new Date(), version: 1 }))
      await t.db.insertInto('deals.deals').values(rows as never).execute()
      await setPolicies({ report_export_max_rows: 1000 })
      try {
        const res = await exportOf('c', rep.deals!, 'csv')
        expect(res.statusCode, res.body).toBe(422)
        expect(res.json().type).toMatch(/export-row-limit$/)
        expect((await audits(C, 'report.exported')).at(-1)).toMatchObject({ outcome: 'failed' })
        // Definice s vlastním limitem pod stropem je záměrně zkrácená a export projde.
        const top = await saveReport('c', 'Prvních 10', { ...DEALS, limit: 10 }, 'private')
        const ok = await exportOf('c', top, 'csv')
        expect(ok.statusCode, ok.body).toBe(200)
        expect(csvRows(ok.body)).toHaveLength(11)
      } finally {
        await setPolicies({ report_export_max_rows: 50000 })
      }
      const ok = await exportOf('c', rep.deals!, 'xlsx')
      expect(ok.statusCode).toBe(200)
      expect(ok.headers['x-report-row-count']).toBe('1002')
    })

    it('denní strop exportů na uživatele vrací 429 a první překročení se zapíše do auditu', async () => {
      await setPolicies({ report_export_daily_limit_per_user: 2 })
      try {
        expect((await exportOf('bi', rep.byOwner!, 'csv')).statusCode).toBe(200)
        expect((await exportOf('bi', rep.byOwner!, 'xlsx')).statusCode).toBe(200)
        const third = await exportOf('bi', rep.byOwner!, 'csv')
        expect(third.statusCode).toBe(429)
        expect(Number(third.headers['retry-after'])).toBeGreaterThan(0)
        expect((await exportOf('bi', rep.byOwner!, 'csv')).statusCode).toBe(429)
        expect(await audits(BI, 'quota.daily_exceeded')).toHaveLength(1)
        expect((await audits(BI, 'report.exported')).length).toBe(2)
      } finally {
        await setPolicies({ report_export_daily_limit_per_user: 50 })
      }
    })

    it('archivovaný report 409, cizí soukromý 404, neplatný formát 422', async () => {
      const own = await saveReport('a', 'Soukromý', DEALS, 'private')
      expect((await exportOf('b', own, 'csv')).statusCode).toBe(404)
      expect((await req('POST', `/v1/reports/${own}/export`, 'a', { format: 'pdf' })).statusCode).toBe(422)
      const r = (await req('GET', `/v1/reports/${own}`, 'a')).json()
      expect((await req('POST', `/v1/reports/${own}/archive`, 'a', {}, { 'if-match': `"${r.version}"` })).statusCode).toBe(200)
      expect((await exportOf('a', own, 'csv')).statusCode).toBe(409)
    })
  })

  describe('sdílení a předání vlastnictví (ADR-194)', () => {
    it('kopie je vlastní soukromý report kopírujícího a nezávisí na originálu', async () => {
      const res = await req('POST', `/v1/reports/${rep.byOwner}/copy`, 'a', { name: 'Moje kopie' })
      expect(res.statusCode, res.body).toBe(201)
      const copy = res.json()
      expect(contract.validateSchema('Report', copy)).toEqual([])
      expect(copy).toMatchObject({ name: 'Moje kopie', visibility: 'private', team_id: null, created_by: A, owner_id: A, status: 'active' })
      expect((await req('GET', `/v1/reports/${copy.id}`, 'b')).statusCode).toBe(404)
      const plain = (await req('POST', `/v1/reports/${rep.deals}/copy`, 'b')).json()
      expect(plain.name).toBe('Obchody')
      // Report, který uživatel nevidí, kopírovat nejde, ani bez oprávnění k zápisu.
      expect((await req('POST', `/v1/reports/${copy.id}/copy`, 'b')).statusCode).toBe(404)
      expect((await req('POST', `/v1/reports/${rep.deals}/copy`, 'ro')).statusCode).toBe(403)
    })

    it('předání soukromého reportu jinému uživateli s auditem, nový vlastník ho vidí a starý ne', async () => {
      const id = await saveReport('a', 'Předávaný', DEALS, 'private')
      const r = (await req('GET', `/v1/reports/${id}`, 'a')).json()
      const bad = await req('POST', `/v1/reports/${id}/transfer`, 'a', { owner_id: RO }, { 'if-match': `"${r.version}"` })
      expect(bad.statusCode).toBe(422)
      expect(bad.json().errors[0].field).toBe('owner_id')
      expect((await req('POST', `/v1/reports/${id}/transfer`, 'a', { owner_id: B }, { 'if-match': '"99"' })).statusCode).toBe(412)
      const res = await req('POST', `/v1/reports/${id}/transfer`, 'a', { owner_id: B }, { 'if-match': `"${r.version}"` })
      expect(res.statusCode, res.body).toBe(200)
      expect(res.json()).toMatchObject({ owner_id: B, created_by: A, version: r.version + 1 })
      expect((await req('GET', `/v1/reports/${id}`, 'a')).statusCode).toBe(404)
      expect((await req('GET', '/v1/reports?visibility=private', 'b')).json().items.map((x: { id: string }) => x.id)).toContain(id)
      expect((await audits(A, 'report.transferred')).at(-1)).toMatchObject({ entity_id: id, changed_fields: ['owner_id'] })
      // Správce cizí soukromý report aktivního vlastníka nevidí ani nepředá.
      expect((await req('POST', `/v1/reports/${id}/transfer`, 'admin', { owner_id: A }, { 'if-match': `"${r.version + 1}"` })).statusCode).toBe(404)
    })

    it('report týmu předá vlastník s crm:reports:share jen členovi týmu se sdílením, firemní jen správce', async () => {
      const id = await saveReport('m', 'Týmový', DEALS, 'team', team1)
      const v = (await req('GET', `/v1/reports/${id}`, 'm')).json().version
      expect((await req('POST', `/v1/reports/${id}/transfer`, 'a', { owner_id: A }, { 'if-match': `"${v}"` })).statusCode).toBe(403)
      // A je v týmu, ale nemá sdílení. C sdílení nemá a je v jiném týmu. Správce může vlastnit cokoli.
      const noShare = await req('POST', `/v1/reports/${id}/transfer`, 'm', { owner_id: A }, { 'if-match': `"${v}"` })
      expect(noShare.statusCode).toBe(422)
      expect(noShare.json().errors[0].message).toContain('sdílet')
      const ok = await req('POST', `/v1/reports/${id}/transfer`, 'm', { owner_id: ADMIN2 }, { 'if-match': `"${v}"` })
      expect(ok.statusCode, ok.body).toBe(200)
      expect(await audits(M, 'report.transferred')).toHaveLength(1)
      expect((await req('POST', `/v1/reports/${rep.deals}/transfer`, 'm', { owner_id: M }, { 'if-match': '"1"' })).statusCode).toBe(403)
    })

    it('zakázaný uživatel: firemní a týmové záznamy zůstávají, soukromé najde a předá jen správce', async () => {
      const priv = await saveReport('b', 'Soukromý B', DEALS, 'private')
      const shared = await saveReport('m', 'Týmový M', DEALS, 'team', team1)
      const dash = await req('POST', '/v1/dashboards', 'b', { name: 'Nástěnka B', visibility: 'private', components: [{ report_id: rep.byOwner, x: 0, y: 0, w: 6, h: 2 }] })
      expect(dash.statusCode, dash.body).toBe(201)
      await t.db.updateTable('platform.users').set({ active: false, deactivated_at: new Date(), deactivation_cause: 'disabled' }).where('id', 'in', [B, M]).execute()
      try {
        // Týmový report neaktivního vlastníka dál vidí a spouští členové týmu.
        expect((await req('GET', `/v1/reports/${shared}`, 'a')).statusCode).toBe(200)
        expect((await req('POST', `/v1/reports/${shared}/run`, 'a', {})).statusCode).toBe(200)
        expect((await req('GET', '/v1/reports?owner_inactive=true', 'a')).statusCode).toBe(403)
        const list = (await req('GET', '/v1/reports?owner_inactive=true', 'admin')).json().items.map((x: { id: string }) => x.id)
        expect(list).toEqual(expect.arrayContaining([priv, shared]))
        expect(list).not.toContain(rep.deals)
        const dashes = (await req('GET', '/v1/dashboards?owner_inactive=true', 'admin')).json().items.map((x: { id: string }) => x.id)
        expect(dashes).toContain(dash.json().id)
        // Neaktivní uživatel novým vlastníkem být nemůže.
        const own = await saveReport('a', 'Pro neaktivního', DEALS, 'private')
        expect((await req('POST', `/v1/reports/${own}/transfer`, 'a', { owner_id: B }, { 'if-match': '"1"' })).json().errors[0].message).toContain('aktivní')
        // Správce soukromý report neaktivního vlastníka otevře a spustí ve svém rozsahu, měnit ho nesmí.
        expect((await req('GET', `/v1/reports/${priv}`, 'admin')).statusCode).toBe(200)
        expect((await req('POST', `/v1/reports/${priv}/run`, 'admin', {})).statusCode).toBe(200)
        expect((await req('PATCH', `/v1/reports/${priv}`, 'admin', { name: 'Jinak' }, { 'if-match': '"1"' })).statusCode).toBe(404)
        expect((await req('GET', `/v1/reports/${priv}`, 'a')).statusCode).toBe(404)
        const moved = await req('POST', `/v1/reports/${priv}/transfer`, 'admin', { owner_id: A }, { 'if-match': '"1"' })
        expect(moved.statusCode, moved.body).toBe(200)
        expect((await req('GET', `/v1/reports/${priv}`, 'a')).json().owner_id).toBe(A)
        const d = await req('POST', `/v1/dashboards/${dash.json().id}/transfer`, 'admin', { owner_id: A }, { 'if-match': '"1"' })
        expect(d.statusCode, d.body).toBe(200)
        expect(contract.validateSchema('Dashboard', d.json())).toEqual([])
        expect(d.json()).toMatchObject({ owner_id: A, created_by: B })
        expect((await audits(ADMIN, 'dashboard.transferred')).at(-1)).toMatchObject({ entity_id: dash.json().id })
        expect((await req('POST', `/v1/reports/${shared}/transfer`, 'admin', { owner_id: ADMIN }, { 'if-match': '"1"' })).statusCode).toBe(200)
      } finally {
        await t.db.updateTable('platform.users').set({ active: true, deactivated_at: null, deactivation_cause: null }).where('id', 'in', [B, M]).execute()
      }
    })
  })

  describe('pevné období (ADR-195)', () => {
    const preview = (who: string, definition: object) => req('POST', '/v1/reports/preview', who, { definition })
    const COUNT = { entity: 'deal', kind: 'summary', aggregates: [{ function: 'count' }] }

    it('filtr in_period s pevným obdobím včetně obou dnů a kontrola od nejvýš do', async () => {
      const range = (from: string, to: string) => ({ ...COUNT, filters: [{ field: 'created_at', operator: 'in_period', value: { from, to } }] })
      expect((await preview('a', range('2020-01-15', '2020-01-15'))).json().total.cells[0]).toBe(1)
      expect((await preview('a', range('2020-01-16', '2020-12-31'))).json().total.cells[0]).toBe(0)
      const bad = await preview('a', range('2020-02-01', '2020-01-01'))
      expect(bad.statusCode).toBe(422)
      expect(bad.json().errors[0].field).toBe('definition.filters.0.value')
      expect((await preview('a', range('2020-02-30', '2020-03-01'))).statusCode).toBe(422)
    })

    it('nástěnka s pevným obdobím, uložení a předchozí stejně dlouhé období u čísla s trendem', async () => {
      const filter = { period: { from: thisMonth.from, to: today() } }
      const bad = await req('POST', '/v1/dashboards', 'a', { name: 'Pevné', visibility: 'private', filter: { period: { from: '2026-02-01', to: '2026-01-01' } }, components: [] })
      expect(bad.statusCode).toBe(422)
      expect(bad.json().errors[0].field).toBe('filter.period')
      const res = await req('POST', '/v1/dashboards', 'a', { name: 'Pevné', visibility: 'private', filter, components: [{ report_id: rep.metric, x: 0, y: 0, w: 4, h: 1 }] })
      expect(res.statusCode, res.body).toBe(201)
      expect(res.json().filter).toEqual(filter)
      const d = res.json()
      const run = await req('POST', `/v1/dashboards/${d.id}/components/${d.components[0].id}/run`, 'a', {})
      expect(run.statusCode, run.body).toBe(200)
      const body = run.json()
      expect(contract.validateSchema('DashboardComponentResult', body)).toEqual([])
      expect(body.applied_filters).toEqual(['period'])
      expect(body.result.total.cells[0]).toBe(1)
      const days = Math.round((Date.parse(today()) - Date.parse(thisMonth.from)) / 86_400_000)
      const prevTo = new Date(Date.parse(thisMonth.from) - 86_400_000).toISOString().slice(0, 10)
      const prevFrom = new Date(Date.parse(prevTo) - days * 86_400_000).toISOString().slice(0, 10)
      expect(body.result.comparison).toMatchObject({ status: 'ok', current_from: thisMonth.from, current_to: today(), previous_from: prevFrom, previous_to: prevTo })
      const wrong = await req('POST', `/v1/dashboards/${d.id}/components/${d.components[0].id}/run`, 'a', { filter: { period: { from: '2026-02-01', to: '2026-01-01' } } })
      expect(wrong.statusCode).toBe(422)
    })
  })
})
