import { sql, type RawBuilder, type SelectQueryBuilder } from 'kysely'
import type { Db, Tx } from './db.js'
import type { Principal } from './permissions.js'
import { definePort } from './modules.js'
import type { CustomFieldDef } from './custom-fields.js'

// Sémantická vrstva reportů (ADR-183). Katalog entit a polí je v kontraktu (x-report-catalog). Zdroj entity dodává modul,
// který entitu vlastní, protože jen on smí číst své schéma (ADR-35, ADR-139). Modul reports zdroje skládá, sám žádnou
// tabulku jiného modulu nezná.

export type ReportFieldType = 'string' | 'enum' | 'boolean' | 'ref' | 'user' | 'number' | 'money' | 'date' | 'datetime' | 'multi_enum'
export const REPORT_FIELD_TYPES: ReportFieldType[] = ['string', 'enum', 'boolean', 'ref', 'user', 'number', 'money', 'date', 'datetime', 'multi_enum']
export type ReportOperator =
  | 'eq' | 'ne' | 'in' | 'not_in' | 'gt' | 'gte' | 'lt' | 'lte' | 'between' | 'contains' | 'starts_with'
  | 'is_empty' | 'is_not_empty' | 'is_current_user' | 'in_team' | 'in_period'
export const REPORT_OPERATORS: ReportOperator[] = ['eq', 'ne', 'in', 'not_in', 'gt', 'gte', 'lt', 'lte', 'between', 'contains', 'starts_with', 'is_empty', 'is_not_empty', 'is_current_user', 'in_team', 'in_period']
export type ReportAggregation = 'sum' | 'avg' | 'min' | 'max'
export type ReportPeriodUnit = 'day' | 'week' | 'month' | 'quarter' | 'year'
export const REPORT_PERIODS: ReportPeriodUnit[] = ['day', 'week', 'month', 'quarter', 'year']
export type ReportScopeKind = 'owner' | 'owner_or_unowned' | 'actor' | 'assignee_or_creator'
const SCOPE_KINDS: ReportScopeKind[] = ['owner', 'owner_or_unowned', 'actor', 'assignee_or_creator']
const REF_KINDS = ['user', 'account', 'contact', 'lead', 'deal', 'activity', 'task', 'stage', 'pipeline', 'legal_entity']

export type CatalogField = {
  key: string
  type: ReportFieldType
  ref: string | null
  // context: název patří ke kontextu záznamu a ukáže se i mimo rozsah dat (ADR-113)
  label: 'scoped' | 'context'
  values: string[] | null
  permission: string
  personal: boolean
  groupable: boolean
  // Přes odkaz jde filtrovat podle polí odkazované entity (ADR-187). Jen u typu ref na entitu katalogu.
  filterThrough: boolean
  // Vlastní pole doplněné do katalogu z metadat za běhu (ADR-199). Klíč v katalogu je cf_<klíč pole>.
  custom?: { key: string; def: CustomFieldDef }
}
// Pole entity pro filtr dashboardu (ADR-190): období, vlastník a tým, právní subjekt a odkaz na záznam daného druhu.
export type DashboardFilterKey = 'period' | 'owner' | 'legal_entity' | 'account' | 'contact' | 'lead' | 'deal'
export const DASHBOARD_FILTER_KEYS: DashboardFilterKey[] = ['period', 'owner', 'legal_entity', 'account', 'contact', 'lead', 'deal']
export type CatalogEntity = { entity: string; module: string; permission: string; scope: ReportScopeKind; fields: Map<string, CatalogField>; dashboardFilters: Partial<Record<DashboardFilterKey, string>> }
export type CatalogType = { operators: ReportOperator[]; aggregations: ReportAggregation[]; periods: ReportPeriodUnit[] }
export type ReportCatalog = { entities: Map<string, CatalogEntity>; types: Map<ReportFieldType, CatalogType> }

type Doc = Record<string, any>

// Načte a ověří x-report-catalog. Chyba zastaví start stejně jako neznámé rozšíření oprávnění (ADR-94).
export function readReportCatalog(doc: Doc, permissions: Set<string>): ReportCatalog {
  const raw = doc['x-report-catalog']
  const errors: string[] = []
  const types = new Map<ReportFieldType, CatalogType>()
  const entities = new Map<string, CatalogEntity>()
  if (!raw) return { entities, types }
  for (const [name, t] of Object.entries<Doc>(raw.types ?? {})) {
    if (!REPORT_FIELD_TYPES.includes(name as ReportFieldType)) errors.push(`typ ${name} není známý`)
    const operators = (t.operators ?? []) as ReportOperator[]
    for (const o of operators) if (!REPORT_OPERATORS.includes(o)) errors.push(`typ ${name}: neznámý operátor ${o}`)
    const aggregations = (t.aggregations ?? []) as ReportAggregation[]
    for (const a of aggregations) if (!['sum', 'avg', 'min', 'max'].includes(a)) errors.push(`typ ${name}: neznámá agregace ${a}`)
    const periods = (t.periods ?? []) as ReportPeriodUnit[]
    for (const p of periods) if (!REPORT_PERIODS.includes(p)) errors.push(`typ ${name}: neznámé období ${p}`)
    types.set(name as ReportFieldType, { operators, aggregations, periods })
  }
  for (const t of REPORT_FIELD_TYPES) if (!types.has(t)) errors.push(`typ ${t} chybí v types`)
  for (const [entity, e] of Object.entries<Doc>(raw.entities ?? {})) {
    if (typeof e.module !== 'string' || !e.module) errors.push(`${entity}: chybí module`)
    if (!permissions.has(e.permission)) errors.push(`${entity}: neznámé oprávnění ${e.permission}`)
    if (!SCOPE_KINDS.includes(e.scope)) errors.push(`${entity}: neznámý rozsah dat ${e.scope}`)
    const fields = new Map<string, CatalogField>()
    for (const [key, f] of Object.entries<Doc>(e.fields ?? {})) {
      const at = `${entity}.${key}`
      if (!/^[a-z][a-z0-9_]{0,49}$/.test(key)) errors.push(`${at}: neplatný klíč`)
      // Předpona cf_ patří vlastním polím doplněným z metadat (ADR-199).
      if (key.startsWith(CUSTOM_PREFIX)) errors.push(`${at}: předpona ${CUSTOM_PREFIX} je vyhrazená vlastním polím`)
      if (!REPORT_FIELD_TYPES.includes(f.type)) errors.push(`${at}: neznámý typ ${f.type}`)
      if (!permissions.has(f.permission)) errors.push(`${at}: neznámé oprávnění ${f.permission}`)
      if (typeof f.personal !== 'boolean') errors.push(`${at}: chybí příznak personal`)
      if (typeof f.groupable !== 'boolean') errors.push(`${at}: chybí příznak groupable`)
      const isRef = f.type === 'ref' || f.type === 'user'
      if (isRef && !(REF_KINDS.includes(f.ref) || /^reason:[a-z_]+$/.test(f.ref ?? ''))) errors.push(`${at}: neznámý druh odkazu ${f.ref}`)
      if (f.type === 'user' && f.ref !== 'user') errors.push(`${at}: typ user musí mít ref user`)
      if (!isRef && f.ref !== undefined) errors.push(`${at}: ref jen u typu ref a user`)
      if (f.type === 'enum' && !(Array.isArray(f.values) && f.values.length)) errors.push(`${at}: enum bez hodnot`)
      if (f.type !== 'enum' && f.values !== undefined) errors.push(`${at}: values jen u typu enum`)
      if (f.label !== undefined && (f.label !== 'context' || f.type !== 'ref')) errors.push(`${at}: label context jen u typu ref`)
      if (f.personal && f.groupable) errors.push(`${at}: osobní údaj nejde seskupit`)
      if (f.type === 'money' && f.groupable) errors.push(`${at}: částku nejde seskupit`)
      // multi_enum mají jen vlastní pole vícenásobného číselníku doplněná z metadat (ADR-206).
      if (f.type === 'multi_enum') errors.push(`${at}: typ multi_enum mají jen vlastní pole`)
      if (f.filter_through !== undefined && (f.filter_through !== true || f.type !== 'ref' || key === 'id')) errors.push(`${at}: filter_through jen jako true u odkazu, ne u id`)
      fields.set(key, {
        key,
        type: f.type,
        ref: isRef ? f.ref : null,
        label: f.label === 'context' ? 'context' : 'scoped',
        values: f.type === 'enum' ? f.values : null,
        permission: f.permission,
        personal: f.personal === true,
        groupable: f.groupable === true,
        filterThrough: f.filter_through === true,
      })
    }
    if (!fields.has('id')) errors.push(`${entity}: chybí pole id`)
    // Filtr dashboardu míří jen na pole entity se správným typem a operátorem (ADR-190).
    const dashboardFilters: Partial<Record<DashboardFilterKey, string>> = {}
    for (const [key, fieldKey] of Object.entries<string>(e.dashboard_filters ?? {})) {
      const at = `${entity}.dashboard_filters.${key}`
      const f = fields.get(fieldKey)
      if (!DASHBOARD_FILTER_KEYS.includes(key as DashboardFilterKey)) errors.push(`${at}: neznámý filtr dashboardu`)
      else if (!f) errors.push(`${at}: pole ${fieldKey} není v entitě`)
      else if (key === 'period' && f.type !== 'date' && f.type !== 'datetime') errors.push(`${at}: období jen nad polem data nebo okamžiku`)
      else if (key === 'owner' && f.type !== 'user') errors.push(`${at}: vlastník jen nad polem typu user`)
      else if (key !== 'period' && key !== 'owner' && (f.type !== 'ref' || f.ref !== key)) errors.push(`${at}: pole ${fieldKey} neodkazuje na ${key}`)
      else dashboardFilters[key as DashboardFilterKey] = fieldKey
    }
    entities.set(entity, { entity, module: e.module, permission: e.permission, scope: e.scope, fields, dashboardFilters })
  }
  // Filtr přes odkaz míří jen na entitu katalogu (ADR-187).
  for (const e of entities.values()) for (const f of e.fields.values()) if (f.filterThrough && !entities.has(f.ref!)) errors.push(`${e.entity}.${f.key}: filter_through míří na ${f.ref}, která není entitou katalogu`)
  if (errors.length) throw new Error(`Kontrakt má neplatný x-report-catalog (ADR-183):\n${errors.join('\n')}`)
  return { entities, types }
}

// Vstup filtru rozsahu dat. owners jsou vlastníci v rozsahu uživatele, null znamená bez omezení (ADR-104).
export type ReportScopeInput = { db: Db | Tx; principal: Principal; owners: string[] | null; today: string }

// Peněžní pole zdroje. Měna a datum přepočtu jsou výrazy nad tabulkami vlastního modulu (ADR-177, ADR-186).
export type ReportMoney = { currency: RawBuilder<string>; conversionDate(today: string): RawBuilder<string> }

// Zdroj entity v modulu, který ji vlastní (ADR-183). Výrazy polí odkazují jen na tabulky vlastního schématu.
export type ReportSource = {
  entity: string
  // Výchozí dotaz se základní podmínkou, například bez sloučených záznamů, které jen přesměrovávají na přeživší (ADR-172).
  from(db: Db | Tx): SelectQueryBuilder<any, any, {}>
  fields: Record<string, RawBuilder<unknown>>
  // Filtr rozsahu dat jako výraz SQL. Vyhodnocení ho přidá do každého dotazu. Bez omezení vrací true, nikdy nic nevynechá.
  scope(input: ReportScopeInput): Promise<RawBuilder<boolean>>
  money?: ReportMoney
  // Právní subjekt záznamu pro určení cílové měny podle filtru (ADR-176, ADR-186). Klíč pole v katalogu.
  legalEntityField?: string
  // Sloupec JSONB s hodnotami vlastních polí entity ve vlastním schématu modulu (ADR-199).
  custom?: RawBuilder<unknown>
}

// Poddotaz id odkazovaných záznamů pro filtr přes odkaz (ADR-187). Skládá se jen ze zdroje modulu, který odkazovanou entitu
// vlastní: jeho výchozího dotazu, filtru rozsahu dat spouštějícího a podmínky nad výrazem jeho pole. Rozsah dat je v poddotazu
// vždy, takže záznam s odkazem mimo rozsah podmínku nesplní nikdy a odpověď nezávisí na hodnotách záznamů mimo rozsah.
export function referenceIds(source: ReportSource, db: Db | Tx, scope: RawBuilder<boolean>, condition: RawBuilder<boolean>) {
  return source.from(db).where(scope).where(condition).select(source.fields.id!.as('ref_id'))
}

// Popisek odkazu (ADR-183). Popisek záznamu se ukáže jen v rozsahu dat uživatele, jinak restricted.
export type LookupLabel = { label: string | null; translations?: Record<string, string>; anonymized?: boolean; restricted?: boolean }
export type ReportLookup = {
  kind: string
  // Oprávnění ke čtení popisku, null znamená bez omezení (uživatelé, fáze, číselníky).
  permission: string | null
  labels(db: Db | Tx, ids: string[], owners: string[] | null): Promise<Map<string, LookupLabel>>
  // Id aktivních záznamů (existuje, není archivovaný, sloučený ani anonymizovaný) pro zápis odkazu z vlastního pole (ADR-198).
  // Jen u druhů, na které vlastní pole typu record smí odkazovat.
  active?(db: Db | Tx, ids: string[]): Promise<Set<string>>
}

// Činitele přepočtu měn pro peněžní agregace (ADR-177, ADR-186). Setiny cílové měny = divRound(setiny × num, den).
export type ConversionPair = { currency: string; date: string }
export type ConversionFactor = { num: string; den: string; rateDate: string; provisional: boolean }
export type CurrencyConversion = (db: Db | Tx, pairs: ConversionPair[], target: string) => Promise<{ factors: Map<string, ConversionFactor>; missing: ConversionPair[] }>
export const factorKey = (p: ConversionPair) => `${p.currency}|${p.date}`

// Volitelný port platformy (ADR-162), který implementuje konektor kurzů fx. Vlastní ho platforma, ne modul reports,
// protože implementace závisí na vlastníkovi: fx závislý na reports by blokoval vypnutí reportů a reports závislé na fx
// by blokovaly vypnutí konektoru kurzů (ADR-155). Report s vypnutým fx, který potřebuje přepočet, vrátí 409.
export const currencyConversionPort = definePort<CurrencyConversion>('platform', 'currency_conversion', { optional: true })

// Zdroje a popisky z registru musí přesně odpovídat katalogu (ADR-183). Chyba zastaví start.
export function checkReportSources(catalog: ReportCatalog, modules: { id: string; reportSources?: ReportSource[]; reportLookups?: ReportLookup[] }[]): string[] {
  const errors: string[] = []
  const sources = new Map<string, { module: string; source: ReportSource }>()
  for (const m of modules) {
    for (const s of m.reportSources ?? []) {
      const other = sources.get(s.entity)
      if (other) errors.push(`${m.id}: zdroj reportu ${s.entity} už dodává modul ${other.module}`)
      else sources.set(s.entity, { module: m.id, source: s })
    }
  }
  for (const [entity, e] of catalog.entities) {
    const found = sources.get(entity)
    if (!found) {
      errors.push(`entita reportu ${entity} nemá zdroj`)
      continue
    }
    if (found.module !== e.module) errors.push(`entitu reportu ${entity} dodává modul ${found.module}, katalog uvádí ${e.module}`)
    for (const key of e.fields.keys()) if (!found.source.fields[key]) errors.push(`${entity}.${key}: pole katalogu nemá zdroj`)
    for (const key of Object.keys(found.source.fields)) if (!e.fields.has(key)) errors.push(`${entity}.${key}: pole zdroje není v katalogu`)
    const hasMoney = [...e.fields.values()].some((f) => f.type === 'money')
    if (hasMoney && !found.source.money) errors.push(`${entity}: peněžní pole bez měny a data přepočtu`)
    if (found.source.legalEntityField && e.fields.get(found.source.legalEntityField)?.ref !== 'legal_entity') errors.push(`${entity}: legalEntityField neodkazuje na právní subjekt`)
  }
  for (const entity of sources.keys()) if (!catalog.entities.has(entity)) errors.push(`zdroj reportu ${entity} není v katalogu`)
  const lookups = new Map<string, string>()
  for (const m of modules) {
    for (const l of m.reportLookups ?? []) {
      const other = lookups.get(l.kind)
      if (other) errors.push(`${m.id}: popisek ${l.kind} už dodává modul ${other}`)
      else lookups.set(l.kind, m.id)
    }
  }
  const needed = new Set([...catalog.entities.values()].flatMap((e) => [...e.fields.values()].map((f) => f.ref).filter((r): r is string => r !== null)))
  // Uživatele popisuje platforma, aktivity a úkoly popisek nemají.
  for (const kind of needed) if (!['user', 'activity', 'task'].includes(kind) && !lookups.has(kind)) errors.push(`druh odkazu ${kind} nemá popisek`)
  return errors
}

// ---------- vlastní pole v reportech (ADR-199) ----------

export const CUSTOM_PREFIX = 'cf_'
// Typy vlastních polí v reportech (ADR-199, ADR-206). Dlouhý text je text, který nejde seskupit, částka nese vlastní měnu
// v každé hodnotě a vícenásobný číselník je typ multi_enum s polem kódů.
const CUSTOM_REPORT_TYPES: Record<CustomFieldDef['type'], ReportFieldType> = {
  text: 'string',
  long_text: 'string',
  money: 'money',
  multi_picklist: 'multi_enum',
  number: 'number',
  date: 'date',
  datetime: 'datetime',
  boolean: 'boolean',
  picklist: 'enum',
  user: 'user',
  record: 'ref',
}

// Katalog doplněný o vlastní pole entit, jejichž zdroj nese sloupec custom. Archivovaná pole zůstávají, aby uložené reporty
// dál běžely nad uloženými hodnotami. Oprávnění pole je oprávnění entity, osobní údaj nejde seskupit ani filtrovat hodnotou
// v uložené definici stejně jako u pevných polí (ADR-184, ADR-186).
export function withCustomFields(catalog: ReportCatalog, defs: CustomFieldDef[], sources: Map<string, ReportSource>): ReportCatalog {
  const entities = new Map(catalog.entities)
  for (const d of defs) {
    const type = CUSTOM_REPORT_TYPES[d.type]
    const base = entities.get(d.entity)
    if (!type || !base || !sources.get(d.entity)?.custom) continue
    const e = entities.get(d.entity) === catalog.entities.get(d.entity) ? { ...base, fields: new Map(base.fields) } : base
    entities.set(d.entity, e)
    const key = `${CUSTOM_PREFIX}${d.key}`
    e.fields.set(key, {
      key,
      type,
      ref: type === 'user' ? 'user' : type === 'ref' ? d.refEntity : null,
      label: 'scoped',
      values: type === 'enum' || type === 'multi_enum' ? d.options.map((o) => o.code) : null,
      permission: e.permission,
      personal: d.personal,
      groupable: !d.personal && d.type !== 'long_text' && d.type !== 'money' && d.type !== 'multi_picklist',
      filterThrough: type === 'ref' && catalog.entities.has(d.refEntity!),
      custom: { key: d.key, def: d },
    })
  }
  return { entities, types: catalog.types }
}

// Výraz pole ve zdroji: pevné pole z výrazů zdroje, vlastní pole z JSONB sloupce custom s převodem podle typu.
export function fieldExpr(source: ReportSource, f: CatalogField): RawBuilder<unknown> {
  if (!f.custom) return source.fields[f.key]!
  const value = sql`(${source.custom!} ->> ${f.custom.key})`
  switch (f.type) {
    case 'money':
      return sql`((${source.custom!} -> ${f.custom.key}) ->> 'amount')::numeric`
    case 'multi_enum':
      return sql`(${source.custom!} -> ${f.custom.key})`
    case 'number':
      return sql`${value}::numeric`
    case 'boolean':
      return sql`${value}::boolean`
    case 'date':
      return sql`${value}::date`
    case 'datetime':
      return sql`${value}::timestamptz`
    case 'user':
    case 'ref':
      return sql`${value}::uuid`
    default:
      return value
  }
}

// Měna peněžního pole: u vlastního pole měna uložená v hodnotě, u pevného pole měna zdroje (ADR-186, ADR-206).
export function fieldCurrencyExpr(source: ReportSource, f: CatalogField): RawBuilder<string> | null {
  if (f.type !== 'money') return null
  if (f.custom) return sql<string>`((${source.custom!} -> ${f.custom.key}) ->> 'currency')`
  return source.money?.currency ?? null
}

// Datum přepočtu peněžního pole: datum zdroje (u obchodu datum uzavření, u otevřeného dnešek), u entity bez peněz zdroje
// dnešek, tedy poslední dostupný kurz jako u otevřeného obchodu (ADR-177, ADR-206).
export function fieldConversionDate(source: ReportSource, today: string): RawBuilder<string> {
  return source.money ? source.money.conversionDate(today) : sql<string>`${today}::date`
}
