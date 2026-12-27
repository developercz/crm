import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { configPackage, contract, createTestApp, ROOT, type TestApp } from './helpers.js'
import { canonical, compareVersions, itemFingerprint, sha256 } from '../src/platform/config-package.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const ADMIN = randomUUID()
const ADMIN2 = randomUUID()
const SALES = randomUUID()
const T_ADMIN = randomUUID()
const T_ADMIN2 = randomUUID()

type Pkg = { format_version: number; contract_version: string; modules: string[]; kinds: string[]; items: Item[]; skipped: { kind: string; key: string; reason: string }[]; fingerprint: string; source: { environment: string | null } }
type Item = { kind: string; key: string; status: 'active' | 'archived'; data: Record<string, any>; fingerprint: string }
type Diff = { kind: string; key: string; action: string; reason: string; proposed: string | null; resolvable: boolean; incompatible: string[]; sensitive: string[]; changes: { path: string }[]; errors: { field: string; message: string }[] }

const KINDS = ['role', 'feature_flag', 'policy', 'work_calendar', 'reason_code', 'custom_field', 'pipeline', 'process_definition', 'discount_rule', 'validation_rule', 'page_layout', 'lead_conversion_mapping', 'report', 'dashboard']

// Balíček upravený v testu dostane nové otisky položek i balíčku, jako by ho vyexportovalo jiné prostředí.
function refingerprint(pkg: Pkg): Pkg {
  const items = pkg.items.map((i) => ({ ...i, fingerprint: itemFingerprint(i) }))
  const order = new Map(KINDS.map((k, i) => [k, i]))
  const sorted = [...items].sort((a, b) => order.get(a.kind)! - order.get(b.kind)! || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  return { ...pkg, items, fingerprint: sha256(canonical(sorted.map((i) => ({ kind: i.kind, key: i.key, fingerprint: i.fingerprint })))) }
}

// Balíček konfigurace mezi prostředími (ADR-211, ADR-212). Zdroj a cíl jsou dvě samostatné databáze jako dvě prostředí.
describe.skipIf(!DATABASE_URL)('balíček konfigurace mezi prostředími', () => {
  let src: TestApp
  let dst: TestApp
  const auth: Record<string, string> = {}
  const call = (t: TestApp, method: string, url: string, who: string, payload?: object, ifMatch?: number) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(method !== 'GET' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch !== undefined ? { 'if-match': `"${ifMatch}"` } : {}) },
      ...(payload ? { payload } : {}),
    })
  const s = (method: string, url: string, payload?: object, ifMatch?: number) => call(src, method, url, 'admin', payload, ifMatch)
  const d = (method: string, url: string, payload?: object, ifMatch?: number, who = 'dadmin') => call(dst, method, url, who, payload, ifMatch)
  const ok = async (p: Promise<{ statusCode: number; body: string; json(): any }>, status = [200, 201]) => {
    const r = await p
    expect(status, r.body).toContain(r.statusCode)
    return r.json()
  }
  const exportFrom = async (t: TestApp, who: string): Promise<Pkg> => {
    const r = await call(t, 'GET', '/v1/settings/config/export', who)
    expect(r.statusCode, r.body).toBe(200)
    expect(contract.validateSchema('ConfigPackage', r.json())).toEqual([])
    expect(configPackage.validate(r.json())).toEqual([])
    return r.json()
  }
  const preview = async (pkg: Pkg) => {
    const r = await d('POST', '/v1/settings/config/imports', { package: pkg, file_name: 'balicek.json' })
    expect(r.statusCode, r.body).toBe(201)
    expect(contract.validateSchema('ConfigImport', r.json())).toEqual([])
    return r.json() as { id: string; version: number; status: string; items: Diff[]; summary: Record<string, number>; requires_approval: boolean; approval_reasons: string[] }
  }
  const diffOf = (imp: { items: Diff[] }, kind: string, key: string) => imp.items.find((i) => i.kind === kind && i.key === key)!
  let pipelineKey = ''
  let stageIds: Record<string, string> = {}

  beforeAll(async () => {
    src = await createTestApp(DATABASE_URL!)
    dst = await createTestApp(DATABASE_URL!)
    auth.admin = await src.signIn(ADMIN, ['admin'])
    auth.admin2 = await src.signIn(ADMIN2, ['admin'])
    auth.sales = await src.signIn(SALES, ['sales'])
    auth.dadmin = await dst.signIn(T_ADMIN, ['admin'])
    auth.dadmin2 = await dst.signIn(T_ADMIN2, ['admin'])

    // Jazyk překladů konfigurovaných názvů musí být registrovaný v obou prostředích.
    await ok(s('POST', '/v1/settings/locales', { code: 'en', name: 'English' }))
    await ok(d('POST', '/v1/settings/locales', { code: 'en', name: 'English' }))
    // Konfigurace zdroje: všechny druhy položek a k nim data, která v balíčku být nesmí.
    await ok(s('POST', '/v1/settings/custom-fields', { entity: 'account', key: 'segment', type: 'picklist', label: 'Segment', label_translations: { en: 'Segment' }, options: [{ code: 'smb', label: 'Malé firmy' }, { code: 'ent', label: 'Velké firmy' }] }))
    await ok(s('POST', '/v1/settings/custom-fields', { entity: 'deal', key: 'poznamka_obchodu', type: 'text', label: 'Poznámka' }))
    await ok(s('POST', '/v1/settings/reason-codes', { list: 'deal_loss', code: 'cena_konkurence', label: 'Cena konkurence' }))
    const cz = (await ok(s('GET', '/v1/settings/calendars'))).items.find((c: { code: string }) => c.code === 'CZ')
    await ok(s('POST', '/v1/settings/calendars', { code: 'FIRMA-CZ', name: 'Firemní Česko', extends_id: cz.id, weekdays: [1, 2, 3, 4, 5], work_start: '08:00', work_end: '16:30', holidays: [{ name: 'Firemní den', kind: 'fixed', month: 6, day: 15 }] }))
    const pipeline = await ok(
      s('POST', '/v1/pipelines', {
        name: 'Obchod B2B',
        name_translations: { en: 'B2B sales' },
        stages: [
          { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
          { name: 'Nabídka', probability: 0.5, forecast_category: 'best_case', order: 20, gates: [{ process_type: 'presales', required_outcome: 'completed' }] },
          { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 30, is_won: true },
          { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 40, is_lost: true },
        ],
      }),
    )
    pipelineKey = pipeline.id
    stageIds = Object.fromEntries(pipeline.stages.map((x: { name: string; id: string }) => [x.name, x.id]))
    await ok(s('POST', '/v1/settings/discount-rules', { level: 1, active: true, min_discount_percent: 10, approver: { kind: 'manager_level', manager_level: 1 } }))
    await ok(s('POST', '/v1/settings/validation-rules', { entity: 'deal', name: 'Nabídka s poznámkou', operations: ['update', 'transition'], condition: { all: [{ field: 'stage_id', op: 'eq', value: stageIds.Nabídka }, { field: 'custom.poznamka_obchodu', op: 'is_empty' }] }, error_field: 'custom.poznamka_obchodu', message: 'Doplňte poznámku' }))
    await ok(s('POST', '/v1/settings/page-layouts', { entity: 'account', name: 'Obchodníci', roles: ['sales'], sections: [{ key: 'hlavni', label: 'Hlavní', columns: 2, fields: [{ field: 'name' }, { field: 'owner_id' }, { field: 'custom.segment' }] }] }))
    const report = await ok(s('POST', '/v1/reports', { name: 'Obchody v nabídce', visibility: 'company', definition: { entity: 'deal', kind: 'tabular', columns: ['name', 'amount'], filters: [{ field: 'stage_id', operator: 'eq', value: stageIds.Nabídka }] } }))
    await ok(s('POST', '/v1/dashboards', { name: 'Vedení', visibility: 'company', components: [{ report_id: report.id, x: 0, y: 0, w: 6, h: 2 }] }))
    // Soukromý report a firemní report s odkazem na uživatele do balíčku nepatří.
    await ok(s('POST', '/v1/reports', { name: 'Moje soukromé', visibility: 'private', definition: { entity: 'deal', kind: 'tabular', columns: ['name'] } }))
    await ok(s('POST', '/v1/reports', { name: 'Obchody Adama', visibility: 'company', definition: { entity: 'deal', kind: 'tabular', columns: ['name'], filters: [{ field: 'owner_id', operator: 'eq', value: ADMIN }] } }))
    const mapping = await ok(s('GET', '/v1/settings/lead-conversion-mapping'))
    void mapping
    // Data záznamů s osobními údaji ve zdroji.
    const account = await ok(s('POST', '/v1/accounts', { name: 'Novák a syn s.r.o.', owner_id: ADMIN }))
    await ok(s('POST', '/v1/contacts', { first_name: 'Jaroslava', last_name: 'Tajná', email: 'jaroslava.tajna@example.cz', account_id: account.id, owner_id: ADMIN }))
  })
  afterAll(async () => {
    await src?.close()
    await dst?.close()
  })

  it('export nese všechny druhy položek se stabilními klíči a bez dat záznamů, osobních údajů a tajemství', async () => {
    expect((await call(src, 'GET', '/v1/settings/config/export', 'sales')).statusCode).toBe(403)
    expect((await call(src, 'POST', '/v1/settings/config/imports', 'sales', { package: {} })).statusCode).toBe(403)
    const pkg = await exportFrom(src, 'admin')
    expect(pkg.source.environment).toBe('test')
    expect(pkg.contract_version).toBe(contract.version)
    expect(new Set(pkg.items.map((i) => i.kind))).toEqual(new Set(KINDS))
    const text = JSON.stringify(pkg)
    for (const secret of ['jaroslava', 'Tajná', 'Novák a syn', ADMIN, ADMIN2, SALES]) expect(text.toLowerCase()).not.toContain(secret.toLowerCase())
    expect(text).not.toMatch(/password|secret|token|client_secret/i)
    const keys = pkg.items.map((i) => `${i.kind}/${i.key}`)
    expect(keys).toEqual(expect.arrayContaining(['custom_field/account.segment', 'reason_code/deal_loss.cena_konkurence', 'work_calendar/FIRMA-CZ', 'process_definition/presales', 'role/sales', 'policy/allowed_currencies', 'lead_conversion_mapping/lead_conversion', `pipeline/${pipelineKey}`]))
    // Odkazy mezi položkami vedou přes klíče, ne id prostředí.
    const rule = pkg.items.find((i) => i.kind === 'validation_rule')!
    expect(rule.data.condition.all[0].value).toEqual({ $ref: 'stage', key: `${pipelineKey}/${stageIds.Nabídka}` })
    const cal = pkg.items.find((i) => i.key === 'FIRMA-CZ')!
    expect(cal.data.extends).toEqual({ $ref: 'work_calendar', key: 'CZ' })
    const dash = pkg.items.find((i) => i.kind === 'dashboard')!
    expect(dash.data.components[0].report.$ref).toBe('report')
    expect(pkg.items.filter((i) => i.kind === 'report').map((i) => i.data.name)).toEqual(['Obchody v nabídce'])
    expect(pkg.skipped).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'report', reason: 'environment_reference' })]))
    // Kill switch modulů se nepřenáší, jen funkční flagy.
    expect(pkg.items.filter((i) => i.kind === 'feature_flag').map((i) => i.key)).toEqual(['feature.margin_rules'])
    const audit = await src.db.selectFrom('platform.audit_events').selectAll().where('action', '=', 'config.exported').execute()
    expect(audit).toHaveLength(1)
    expect(audit[0]!.changed_fields).toEqual(pkg.kinds)
  })

  it('schéma balíčku a kompatibilita: neplatný balíček, novější kontrakt, vypnutý modul a změněný obsah vrací 422', async () => {
    const pkg = await exportFrom(src, 'admin')
    const bad = await d('POST', '/v1/settings/config/imports', { package: { ...pkg, format_version: 2 } })
    expect(bad.statusCode).toBe(422)
    expect(bad.json().errors.map((e: { field: string }) => e.field)).toContain('package.format_version')
    const newer = await d('POST', '/v1/settings/config/imports', { package: { ...pkg, contract_version: '99.0.0' } })
    expect(newer.statusCode).toBe(422)
    expect(newer.json().errors.map((e: { field: string }) => e.field)).toContain('package.contract_version')
    const tampered = { ...pkg, items: pkg.items.map((i) => (i.kind === 'reason_code' ? { ...i, data: { ...i.data, label: 'Podvrh' } } : i)) }
    const t2 = await d('POST', '/v1/settings/config/imports', { package: tampered })
    expect(t2.statusCode).toBe(422)
    expect(t2.json().errors.some((e: { field: string }) => e.field.endsWith('.fingerprint'))).toBe(true)
    const flags = (await ok(d('GET', '/v1/settings/features'))).items
    const reports = flags.find((f: { key: string }) => f.key === 'module.reports')
    await ok(d('PUT', '/v1/settings/features/module.reports', { enabled: false, reason: 'test' }, reports.version))
    const off = await d('POST', '/v1/settings/config/imports', { package: pkg })
    expect(off.statusCode).toBe(422)
    expect(off.json().errors.map((e: { field: string }) => e.field)).toContain('package.modules')
    const now = (await ok(d('GET', '/v1/settings/features'))).items.find((f: { key: string }) => f.key === 'module.reports')
    await ok(d('PUT', '/v1/settings/features/module.reports', { enabled: true, reason: 'test' }, now.version))
    expect(await dst.db.selectFrom('config.imports').select('id').execute()).toEqual([])
  })

  it('náhled ukáže přidání, aplikace v jedné transakci přenese konfiguraci a druhý import nic nezmění', async () => {
    const pkg = await exportFrom(src, 'admin')
    const imp = await preview(pkg)
    expect(imp.status).toBe('previewed')
    expect(diffOf(imp, 'custom_field', 'account.segment').action).toBe('add')
    expect(diffOf(imp, 'work_calendar', 'FIRMA-CZ').action).toBe('add')
    expect(diffOf(imp, 'work_calendar', 'CZ').action).toBe('unchanged')
    expect(diffOf(imp, 'process_definition', 'presales').action).toBe('unchanged')
    // Položky, které cíl už má jinak a nikdy je neimportoval, jsou konflikt, který jde přepsat jen výslovně.
    const conflicts = imp.items.filter((i) => i.action === 'conflict')
    expect(conflicts.every((c) => c.resolvable && c.reason === 'changed_in_target'), JSON.stringify(conflicts)).toBe(true)
    expect(imp.requires_approval).toBe(false)
    // Náhled nic nezměnil.
    expect((await ok(d('GET', '/v1/settings/custom-fields'))).items).toEqual([])
    const audit = await dst.db.selectFrom('platform.audit_events').select('action').where('entity_type', '=', 'config_import').execute()
    expect(audit.map((a) => a.action)).toEqual(['config.import_previewed'])

    if (conflicts.length) expect((await d('POST', `/v1/settings/config/imports/${imp.id}/apply`, { reason: 'Přenos z testu' }, imp.version)).statusCode).toBe(409)
    const applied = await ok(d('POST', `/v1/settings/config/imports/${imp.id}/apply`, { reason: 'Přenos z testu', overwrite: conflicts.map((c) => `${c.kind}/${c.key}`) }, imp.version))
    expect(applied.status).toBe('applied')

    const target = await exportFrom(dst, 'dadmin')
    const fp = (p: Pkg) => new Map(p.items.map((i) => [`${i.kind}/${i.key}`, i.fingerprint]))
    const sf = fp(pkg)
    const tf = fp(target)
    for (const [k, v] of sf) expect(tf.get(k), k).toBe(v)
    // Odkaz na fázi v pravidle ukazuje na fázi cíle se stejným klíčem.
    const rules = (await ok(d('GET', '/v1/settings/validation-rules'))).items
    const pipelines = (await ok(d('GET', '/v1/pipelines'))).items
    const offer = pipelines[0].stages.find((x: { name: string }) => x.name === 'Nabídka')
    expect(offer.id).not.toBe(stageIds.Nabídka)
    expect(rules[0].condition.all[0].value).toBe(offer.id)

    // Druhý import stejného balíčku je beze změny a nic nezapíše.
    const field = (await ok(d('GET', '/v1/settings/custom-fields'))).items.find((f: { key: string }) => f.key === 'segment')
    const again = await preview(pkg)
    expect(again.items.filter((i) => i.action !== 'unchanged')).toEqual([])
    await ok(d('POST', `/v1/settings/config/imports/${again.id}/apply`, { reason: 'Znovu' }, again.version))
    const after = (await ok(d('GET', '/v1/settings/custom-fields'))).items.find((f: { key: string }) => f.key === 'segment')
    expect(after.version).toBe(field.version)
  })

  it('změna v cíli od posledního importu je konflikt, který přepíše jen výslovné overwrite', async () => {
    const field = (await ok(d('GET', '/v1/settings/custom-fields'))).items.find((f: { key: string }) => f.key === 'segment')
    await ok(d('PATCH', `/v1/settings/custom-fields/${field.id}`, { label: 'Segment v cíli' }, field.version))
    const sf = (await ok(s('GET', '/v1/settings/custom-fields'))).items.find((f: { key: string }) => f.key === 'segment')
    await ok(s('PATCH', `/v1/settings/custom-fields/${sf.id}`, { label: 'Segment zákazníka' }, sf.version))
    const imp = await preview(await exportFrom(src, 'admin'))
    const c = diffOf(imp, 'custom_field', 'account.segment')
    expect(c).toMatchObject({ action: 'conflict', reason: 'changed_in_target', proposed: 'change', resolvable: true })
    expect(c.changes.map((x) => x.path)).toEqual(['label'])
    const r = await d('POST', `/v1/settings/config/imports/${imp.id}/apply`, { reason: 'x' }, imp.version)
    expect(r.statusCode).toBe(409)
    expect((await d('POST', `/v1/settings/config/imports/${imp.id}/apply`, { reason: 'x', overwrite: ['custom_field/neni'] }, imp.version)).statusCode).toBe(422)
    await ok(d('POST', `/v1/settings/config/imports/${imp.id}/apply`, { reason: 'x', overwrite: ['custom_field/account.segment'] }, imp.version))
    expect((await ok(d('GET', '/v1/settings/custom-fields'))).items.find((f: { key: string }) => f.key === 'segment').label).toBe('Segment zákazníka')
  })

  it('nekompatibilní změna typu pole a neplatná položka zastaví aplikaci a nic se nezmění', async () => {
    const pkg = await exportFrom(src, 'admin')
    const changed = refingerprint({
      ...pkg,
      items: pkg.items.map((i) => (i.key === 'account.segment' ? { ...i, data: { ...i.data, type: 'number' } } : i.kind === 'reason_code' && i.key === 'deal_loss.cena_konkurence' ? { ...i, data: { ...i.data, label: 'x'.repeat(100) + 'y' } } : i)),
    })
    const schemaErr = await d('POST', '/v1/settings/config/imports', { package: changed })
    // Popisek nad 100 znaků zachytí už schéma balíčku.
    expect(schemaErr.statusCode).toBe(422)
    const typeOnly = refingerprint({ ...pkg, items: pkg.items.map((i) => (i.key === 'account.segment' ? { ...i, data: { ...i.data, type: 'number' } } : i)) })
    const imp = await preview(typeOnly)
    const c = diffOf(imp, 'custom_field', 'account.segment')
    expect(c).toMatchObject({ action: 'conflict', reason: 'incompatible', resolvable: false })
    expect(c.incompatible).toContain('custom_field_type')
    expect((await d('POST', `/v1/settings/config/imports/${imp.id}/apply`, { reason: 'x', overwrite: ['custom_field/account.segment'] }, imp.version)).statusCode).toBe(422)
    expect((await d('POST', `/v1/settings/config/imports/${imp.id}/apply`, { reason: 'x' }, imp.version)).statusCode).toBe(409)
    // Neplatná položka podle pravidel operace: pipeline bez prohrané fáze odhalí zkušební zápis.
    const invalid = refingerprint({
      ...pkg,
      items: pkg.items.map((i) => (i.kind === 'pipeline' ? { ...i, data: { ...i.data, name: 'Obchod B2B upravený', stages: i.data.stages.map((x: Record<string, unknown>) => ({ ...x, is_lost: false })) } } : i)),
    })
    const inv = await preview(invalid)
    const p = diffOf(inv, 'pipeline', pipelineKey)
    expect(p).toMatchObject({ action: 'conflict', reason: 'invalid', resolvable: false })
    expect(p.errors.length).toBeGreaterThan(0)
    expect(typeof p.errors[0]!.message).toBe('string')
    expect((await ok(d('GET', '/v1/pipelines'))).items[0].name).toBe('Obchod B2B')
  })

  it('položky se nemažou: archivace ve zdroji archivuje v cíli a položka cíle mimo balíček je konflikt s návrhem archivace', async () => {
    const sf = (await ok(s('GET', '/v1/settings/custom-fields'))).items.find((f: { key: string }) => f.key === 'poznamka_obchodu')
    await ok(s('PATCH', `/v1/settings/custom-fields/${sf.id}`, { status: 'archived' }, sf.version))
    await ok(d('POST', '/v1/settings/reason-codes', { list: 'deal_loss', code: 'jen_v_cili', label: 'Jen v cíli' }))
    const imp = await preview(await exportFrom(src, 'admin'))
    expect(diffOf(imp, 'custom_field', 'deal.poznamka_obchodu')).toMatchObject({ action: 'archive', reason: 'archived_in_source' })
    expect(diffOf(imp, 'reason_code', 'deal_loss.jen_v_cili')).toMatchObject({ action: 'conflict', reason: 'changed_in_target', proposed: 'archive' })
    await ok(d('POST', `/v1/settings/config/imports/${imp.id}/apply`, { reason: 'x', overwrite: ['reason_code/deal_loss.jen_v_cili'] }, imp.version))
    const fields = (await ok(d('GET', '/v1/settings/custom-fields'))).items
    expect(fields.find((f: { key: string }) => f.key === 'poznamka_obchodu').status).toBe('archived')
    const codes = (await ok(d('GET', '/v1/settings/reason-codes?include_inactive=true'))).items
    expect(codes.find((c: { code: string }) => c.code === 'jen_v_cili').active).toBe(false)
  })

  it('změna citlivého oprávnění role čeká na schválení jiným správcem a schválení ji zapíše', async () => {
    const roles = (await ok(s('GET', '/v1/settings/roles'))).items
    const sales = roles.find((r: { role: string }) => r.role === 'sales')
    const pkg = await exportFrom(src, 'admin')
    const withCost = refingerprint({ ...pkg, items: pkg.items.map((i) => (i.kind === 'role' && i.key === 'sales' ? { ...i, data: { permissions: [...sales.permissions, 'crm:products:cost'].sort() } } : i)) })
    const imp = await preview(withCost)
    expect(diffOf(imp, 'role', 'sales').sensitive).toEqual(['crm:products:cost'])
    expect(imp.requires_approval).toBe(true)
    const pending = await d('POST', `/v1/settings/config/imports/${imp.id}/apply`, { reason: 'Marže pro obchodníky' }, imp.version)
    expect(pending.statusCode, pending.body).toBe(202)
    expect(pending.json()).toMatchObject({ status: 'pending_approval', approval_reasons: ['sensitive_permissions'] })
    const version = pending.json().version
    expect((await d('POST', `/v1/settings/config/imports/${imp.id}/decision`, { decision: 'approve' }, version)).statusCode).toBe(403)
    const notYet = (await ok(d('GET', '/v1/settings/roles'))).items.find((r: { role: string }) => r.role === 'sales')
    expect(notYet.permissions).not.toContain('crm:products:cost')
    const approved = await ok(d('POST', `/v1/settings/config/imports/${imp.id}/decision`, { decision: 'approve' }, version, 'dadmin2'))
    expect(approved).toMatchObject({ status: 'applied', decided_by: T_ADMIN2, applied_by: T_ADMIN2 })
    const now = (await ok(d('GET', '/v1/settings/roles'))).items.find((r: { role: string }) => r.role === 'sales')
    expect(now.permissions).toContain('crm:products:cost')
    const audit = await dst.db.selectFrom('platform.audit_events').select(['action', 'actor_id', 'changed_fields']).where('entity_type', '=', 'config_import').where('entity_id', '=', imp.id).orderBy('id').execute()
    expect(audit.map((a) => a.action)).toEqual(['config.import_previewed', 'config.import_requested', 'config.import_approved'])
    expect(audit[2]!.changed_fields).toContain('role/sales')
    const roleAudit = await dst.db.selectFrom('platform.audit_events').select(['actor_id', 'reason']).where('action', '=', 'settings.role_permissions_changed').where('entity_id', '=', 'sales').execute()
    expect(roleAudit.at(-1)).toEqual({ actor_id: T_ADMIN2, reason: `config-import:${imp.id}` })
  })

  it('politika always vyžaduje schválení i bez citlivé změny, žadatel může import stáhnout', async () => {
    const pol = await ok(d('GET', '/v1/settings/policies'))
    await ok(d('PATCH', '/v1/settings/policies', { values: { config_import_approval: 'always' }, reason: 'test' }, pol.version))
    const sf = (await ok(s('GET', '/v1/settings/reason-codes'))).items.find((c: { code: string }) => c.code === 'cena_konkurence')
    await ok(s('PATCH', '/v1/settings/reason-codes/deal_loss/cena_konkurence', { label: 'Konkurence byla levnější' }, sf.version))
    const imp = await preview(await exportFrom(src, 'admin'))
    const policy = diffOf(imp, 'policy', 'config_import_approval')
    const overwrite = policy.action === 'conflict' ? ['policy/config_import_approval'] : []
    const r = await d('POST', `/v1/settings/config/imports/${imp.id}/apply`, { reason: 'x', overwrite }, imp.version)
    expect(r.statusCode, r.body).toBe(202)
    expect(r.json().approval_reasons).toContain('policy')
    expect((await d('POST', `/v1/settings/config/imports/${imp.id}/withdraw`, { reason: 'Omyl' }, r.json().version, 'dadmin2')).statusCode).toBe(403)
    const w = await ok(d('POST', `/v1/settings/config/imports/${imp.id}/withdraw`, { reason: 'Omyl' }, r.json().version))
    expect(w.status).toBe('withdrawn')
    const pol2 = await ok(d('GET', '/v1/settings/policies'))
    await ok(d('PATCH', '/v1/settings/policies', { values: { config_import_approval: 'sensitive_only' }, reason: 'test' }, pol2.version))
  })

  it('import nedá víc než ruční změna: druh bez oprávnění je konflikt forbidden a export ho vynechá', async () => {
    const MANAGER = randomUUID()
    const roles = (await ok(d('GET', '/v1/settings/roles'))).items
    const manager = roles.find((r: { role: string }) => r.role === 'manager')
    await ok(d('PUT', '/v1/settings/roles/manager', { permissions: [...manager.permissions, 'crm:settings:config_export', 'crm:settings:config_import'], reason: 'test' }, manager.version))
    auth.dmanager = await dst.signIn(MANAGER, ['manager'])
    const exported = await call(dst, 'GET', '/v1/settings/config/export', 'dmanager')
    expect(exported.statusCode).toBe(200)
    expect(exported.json().skipped).toEqual(expect.arrayContaining([{ kind: 'role', key: '*', reason: 'forbidden' }, { kind: 'custom_field', key: '*', reason: 'forbidden' }]))
    expect(exported.json().kinds).not.toContain('role')
    const pkg = await exportFrom(src, 'admin')
    const r = await call(dst, 'POST', '/v1/settings/config/imports', 'dmanager', { package: pkg })
    expect(r.statusCode, r.body).toBe(201)
    const field = r.json().items.find((i: Diff) => i.kind === 'custom_field')
    expect(field).toMatchObject({ action: 'conflict', reason: 'forbidden', resolvable: false })
    // Politiky čte každý přihlášený, změnit je smí jen crm:settings:admin: zkušební zápis to ukáže jako neplatnou položku.
    const policy = r.json().items.find((i: Diff) => i.kind === 'policy' && i.action === 'conflict' && i.reason === 'invalid')
    if (policy) expect(policy.errors[0].message).toContain('crm:settings:admin')
    const ap = await call(dst, 'POST', `/v1/settings/config/imports/${r.json().id}/apply`, 'dmanager', { reason: 'x' }, r.json().version)
    expect(ap.statusCode).toBe(409)
  })

  it('změna cíle po náhledu odmítne aplikaci jako zastaralou', async () => {
    const imp = await preview(await exportFrom(src, 'admin'))
    await ok(d('POST', '/v1/settings/reason-codes', { list: 'lead_disqualification', code: 'po_nahledu', label: 'Po náhledu' }))
    const overwrite = imp.items.filter((i) => i.action === 'conflict' && i.resolvable).map((i) => `${i.kind}/${i.key}`)
    const r = await d('POST', `/v1/settings/config/imports/${imp.id}/apply`, { reason: 'x', overwrite }, imp.version)
    expect(r.statusCode).toBe(409)
    expect(r.json().detail).toContain('změnila')
  })

  it('historie importů s uloženým rozdílem a původním balíčkem, úklid podle politiky', async () => {
    const list = await ok(d('GET', '/v1/settings/config/imports?limit=50'))
    expect(list.items.length).toBeGreaterThan(5)
    expect(list.items[0].items).toBeUndefined()
    const one = list.items.find((i: { status: string }) => i.status === 'applied')
    const detail = await ok(d('GET', `/v1/settings/config/imports/${one.id}`))
    expect(detail.items.length).toBeGreaterThan(0)
    const pkg = await ok(d('GET', `/v1/settings/config/imports/${one.id}/package`))
    expect(pkg.fingerprint).toBe(one.package_fingerprint)
    await dst.db.updateTable('config.imports').set({ created_at: new Date(Date.now() - 400 * 86_400_000) }).where('id', '=', one.id).execute()
    await dst.scheduler.run('config.import_retention')
    expect(await dst.db.selectFrom('config.imports').select('id').where('id', '=', one.id).execute()).toEqual([])
    // Otisky posledního importu zůstávají, aby další import poznal změny v cíli.
    expect((await dst.db.selectFrom('config.item_state').select('key').execute()).length).toBeGreaterThan(0)
  })

})

// Balíčky konfigurace uložené v gitu k revizi v PR (ADR-211). Kontrola běží v CI s testy API i bez databáze.
describe('balíčky konfigurace v repozitáři', () => {
  it('každý balíček v config/<prostředí> odpovídá schématu, otiskům a není z novější verze kontraktu', () => {
    const dir = resolve(ROOT, 'config')
    const files = existsSync(dir) ? readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.json')) : []
    for (const f of files) {
      const pkg = JSON.parse(readFileSync(resolve(dir, f), 'utf8'))
      expect(configPackage.validate(pkg), f).toEqual([])
      expect(compareVersions(pkg.contract_version, contract.version) <= 0, f).toBe(true)
      for (const i of pkg.items) expect(i.fingerprint, `${f} ${i.kind}/${i.key}`).toBe(itemFingerprint(i))
    }
  })
})
