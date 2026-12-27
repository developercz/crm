import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { CONTRACT_PATH, MESSAGES, contract, createTestApp, modules, type TestApp } from './helpers.js'
import { checkReportSources, readReportCatalog, type ReportFieldType, type ReportSource } from '../src/platform/reports.js'
import type { Principal } from '../src/platform/permissions.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const sources = new Map(modules.flatMap((m) => (m.reportSources ?? []).map((s) => [s.entity, { module: m.id, source: s as ReportSource }] as const)))

// Typy sloupců Postgresu (OID), které typ pole katalogu přijímá.
const OIDS: Record<ReportFieldType, number[]> = {
  string: [25, 1043, 1042],
  enum: [25, 1043],
  boolean: [16],
  ref: [2950],
  user: [2950],
  number: [1700, 23, 20, 21],
  money: [1700],
  date: [1082],
  datetime: [1184],
  // Jen vlastní pole vícenásobného číselníku jako jsonb (ADR-206).
  multi_enum: [3802],
}

// Architektonický test sémantické vrstvy (ADR-183, ADR-185).
describe('katalog reportů odpovídá registru modulů (ADR-183)', () => {
  it('každá entita i pole katalogu má zdroj v modulu z katalogu a naopak, každý druh odkazu má popisek', () => {
    expect(checkReportSources(contract.reportCatalog, modules)).toEqual([])
    // Výčet ReportEntity v kontraktu je přesně seznam entit katalogu.
    const entities = (parse(readFileSync(CONTRACT_PATH, 'utf8')) as { components: { schemas: { ReportEntity: { enum: string[] } } } }).components.schemas.ReportEntity.enum
    expect([...contract.reportCatalog.entities.keys()]).toEqual(entities)
  })

  it('kontrola pozná chybějící a přebytečné pole, zdroj jiného modulu, zdvojený zdroj a chybějící popisek', () => {
    const deal = sources.get('deal')!.source
    const { amount: _, ...withoutAmount } = deal.fields
    const broken = [
      { id: 'deals', reportSources: [{ ...deal, fields: { ...withoutAmount, navic: deal.fields.name! } }], reportLookups: [] },
      { id: 'jiny', reportSources: [deal] },
    ]
    const errors = checkReportSources(contract.reportCatalog, broken)
    expect(errors).toContain('jiny: zdroj reportu deal už dodává modul deals')
    expect(errors).toContain('deal.amount: pole katalogu nemá zdroj')
    expect(errors).toContain('deal.navic: pole zdroje není v katalogu')
    expect(errors).toContain('entita reportu account nemá zdroj')
    expect(errors).toContain('druh odkazu stage nemá popisek')
  })

  it('neplatný katalog zastaví start: neznámé oprávnění, typ, osobní údaj ke seskupení a pole bez příznaků', () => {
    const doc = (fields: object) => ({ 'x-report-catalog': { types: rawTypes(), entities: { x: { module: 'core', permission: 'crm:accounts:read', scope: 'owner', fields: { id: { type: 'ref', ref: 'account', permission: 'crm:accounts:read', personal: false, groupable: false }, ...fields } } } } })
    const perms = new Set(contract.permissions.keys())
    expect(() => readReportCatalog(doc({ a: { type: 'string', permission: 'crm:neni:read', personal: false, groupable: true } }), perms)).toThrow(/neznámé oprávnění crm:neni:read/)
    expect(() => readReportCatalog(doc({ a: { type: 'xml', permission: 'crm:accounts:read', personal: false, groupable: true } }), perms)).toThrow(/neznámý typ xml/)
    expect(() => readReportCatalog(doc({ a: { type: 'string', permission: 'crm:accounts:read', personal: true, groupable: true } }), perms)).toThrow(/osobní údaj nejde seskupit/)
    expect(() => readReportCatalog(doc({ a: { type: 'string', permission: 'crm:accounts:read' } }), perms)).toThrow(/chybí příznak personal/)
    expect(() => readReportCatalog(doc({ a: { type: 'ref', ref: 'neco', permission: 'crm:accounts:read', personal: false, groupable: true } }), perms)).toThrow(/neznámý druh odkazu/)
    // Filtr přes odkaz jen u odkazu na entitu katalogu, ne u id ani u jiného typu (ADR-187).
    expect(() => readReportCatalog(doc({ a: { type: 'ref', ref: 'deal', filter_through: true, permission: 'crm:accounts:read', personal: false, groupable: true } }), perms)).toThrow(/filter_through míří na deal/)
    expect(() => readReportCatalog(doc({ a: { type: 'string', filter_through: true, permission: 'crm:accounts:read', personal: false, groupable: true } }), perms)).toThrow(/filter_through jen jako true u odkazu/)
    expect(() => readReportCatalog(doc({ a: { type: 'ref', ref: 'account', filter_through: false, permission: 'crm:accounts:read', personal: false, groupable: true } }), perms)).toThrow(/filter_through jen jako true u odkazu/)
  })

  it('filtr dashboardu míří jen na pole entity se správným typem (ADR-190)', () => {
    const fields = { id: { type: 'ref', ref: 'account', permission: 'crm:accounts:read', personal: false, groupable: false }, name: { type: 'string', permission: 'crm:accounts:read', personal: false, groupable: true }, owner_id: { type: 'user', ref: 'user', permission: 'crm:accounts:read', personal: false, groupable: true }, created_at: { type: 'datetime', permission: 'crm:accounts:read', personal: false, groupable: true } }
    const doc = (dashboard: object) => ({ 'x-report-catalog': { types: rawTypes(), entities: { x: { module: 'core', permission: 'crm:accounts:read', scope: 'owner', dashboard_filters: dashboard, fields } } } })
    const perms = new Set(contract.permissions.keys())
    expect(readReportCatalog(doc({ period: 'created_at', owner: 'owner_id', account: 'id' }), perms).entities.get('x')!.dashboardFilters).toEqual({ period: 'created_at', owner: 'owner_id', account: 'id' })
    expect(() => readReportCatalog(doc({ period: 'name' }), perms)).toThrow(/období jen nad polem data/)
    expect(() => readReportCatalog(doc({ owner: 'created_at' }), perms)).toThrow(/vlastník jen nad polem typu user/)
    expect(() => readReportCatalog(doc({ deal: 'id' }), perms)).toThrow(/neodkazuje na deal/)
    expect(() => readReportCatalog(doc({ team: 'owner_id' }), perms)).toThrow(/neznámý filtr dashboardu/)
    expect(() => readReportCatalog(doc({ period: 'neni' }), perms)).toThrow(/pole neni není v entitě/)
    // Každá entita kontraktu má pole pro období a vlastníka.
    for (const e of contract.reportCatalog.entities.values()) expect(Object.keys(e.dashboardFilters)).toEqual(expect.arrayContaining(['period', 'owner']))
  })

  it('popisky entit a polí jsou v katalogu textů UI', () => {
    const bundle = MESSAGES.bundles.get('cs-CZ')!
    for (const [entity, e] of contract.reportCatalog.entities) {
      expect(bundle[`reports.entity.${entity}`], entity).toBeTruthy()
      for (const key of e.fields.keys()) expect(bundle[`reports.field.${entity}.${key}`], `${entity}.${key}`).toBeTruthy()
    }
  })
})

function rawTypes() {
  return Object.fromEntries([...contract.reportCatalog.types].map(([k, v]) => [k, v]))
}

describe.skipIf(!DATABASE_URL)('katalog reportů odpovídá skutečným sloupcům a každá entita má filtr rozsahu dat (ADR-183, ADR-185)', () => {
  let t: TestApp
  let client: pg.Client
  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    client = new pg.Client({ connectionString: t.databaseUrl })
    await client.connect()
  })
  afterAll(async () => {
    await client?.end()
    await t?.close()
  })

  it('každé pole katalogu je výraz nad skutečným sloupcem s typem, který typ pole přijímá', async () => {
    const problems: string[] = []
    for (const [entity, e] of contract.reportCatalog.entities) {
      const { source } = sources.get(entity)!
      for (const f of e.fields.values()) {
        const compiled = source.from(t.db).select(source.fields[f.key]!.as('v')).limit(0).compile()
        try {
          const r = await client.query(compiled.sql, compiled.parameters as unknown[])
          const oid = r.fields[0]!.dataTypeID
          const allowed = f.type === 'ref' && f.ref!.startsWith('reason:') ? OIDS.string : OIDS[f.type]
          if (!allowed.includes(oid)) problems.push(`${entity}.${f.key}: typ sloupce ${oid} neodpovídá typu ${f.type}`)
        } catch (err) {
          problems.push(`${entity}.${f.key}: ${(err as Error).message}`)
        }
      }
    }
    expect(problems).toEqual([])
  })

  it('hodnoty polí typu enum odpovídají kontrole CHECK sloupce v databázi', async () => {
    const checked: string[] = []
    for (const [entity, e] of contract.reportCatalog.entities) {
      const { source } = sources.get(entity)!
      for (const f of e.fields.values()) {
        if (f.type !== 'enum') continue
        expect(new Set(f.values).size, `${entity}.${f.key}`).toBe(f.values!.length)
        // Pole přímo nad sloupcem tabulky: hodnoty katalogu jsou přesně hodnoty kontroly CHECK sloupce. Odvozené pole
        // (stav obchodu z příznaků fáze, ADR-45) kontrolu nemá a jeho hodnoty hlídají testy vyhodnocení.
        const compiled = source.from(t.db).select(source.fields[f.key]!.as('v')).compile().sql
        const m = /^select "(\w+)"\."(\w+)" as "v" from "(\w+)"\."(\w+)" as "\1"/.exec(compiled)
        if (!m) continue
        const [, , column, schema, rawTable] = m
        // Kategorie forecastu obchodu kontrolu nemá, hodnotu kopíruje z fáze, kde kontrola je (deals.stages, ADR-40).
        const table = entity === 'deal' && column === 'forecast_category' ? 'stages' : rawTable
        const r = await client.query(
          `SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace
           WHERE c.contype = 'c' AND n.nspname = $1 AND t.relname = $2 AND pg_get_constraintdef(c.oid) ~ ('\\m' || $3 || '\\M') AND pg_get_constraintdef(c.oid) ~ 'ANY|IN'`,
          [schema, table, column],
        )
        expect(r.rows.length, `${entity}.${f.key}: kontrola CHECK sloupce ${schema}.${table}.${column}`).toBe(1)
        const allowed = [...String(r.rows[0].def).matchAll(/'([^']+)'/g)].map((x) => x[1])
        expect([...allowed].sort(), `${entity}.${f.key}`).toEqual([...f.values!].sort())
        checked.push(`${entity}.${f.key}`)
      }
    }
    expect(checked).toEqual(['account.status', 'contact.status', 'contact.master_source', 'lead.source', 'lead.status', 'deal.forecast_category', 'activity.kind', 'activity.source_system', 'task.status'])
  })

  it('filtr rozsahu dat každé entity omezuje dotaz na vlastníky uživatele a bez omezení je jen pro rozsah vše', async () => {
    const me = randomUUID()
    const colleague = randomUUID()
    const principal = { id: me, roles: ['sales'], permissions: new Set<string>(), scope: 'own', has: () => true, displayName: 'x', email: null, clientId: null } as unknown as Principal
    for (const entity of contract.reportCatalog.entities.keys()) {
      const { source } = sources.get(entity)!
      const limited = await source.scope({ db: t.db, principal, owners: [me, colleague], today: '2026-12-25' })
      const compiled = source.from(t.db).where(limited).select(source.fields.id!.as('id')).compile()
      expect(JSON.stringify(compiled.parameters), entity).toContain(colleague)
      // Dotaz s filtrem rozsahu je platný SQL nad skutečnými tabulkami.
      await client.query(compiled.sql, compiled.parameters as unknown[])
      const all = await source.scope({ db: t.db, principal: { ...principal, scope: 'all' } as Principal, owners: null, today: '2026-12-25' })
      expect(all.compile(t.db).sql.trim(), entity).toMatch(/^(true|\(true and not .*\))$/)
    }
  })
})
