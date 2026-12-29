import { randomUUID } from 'node:crypto'
import { sql, type Selectable } from 'kysely'
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import type { Database, Db, Tx } from './db.js'
import { msg, problems, ProblemError, type FieldError } from './problem.js'
import { formatErrors } from './contract.js'
import { requireVersion } from './http.js'
import { settingsChanged } from './settings-version.js'
import type { PolicyReader } from './policies.js'
import { fromCents, toCents } from './money.js'
import type { LookupLabel, ReportLookup } from './reports.js'
import type { Principal } from './permissions.js'
import { changesBetween, recordCustomValueChanges } from './custom-value-history.js'

// Vlastní pole firem, kontaktů, leadů a obchodů (ADR-196 až ADR-198). Metadata jsou v platform.custom_fields a spravuje je modul
// nastavení jen přes funkce tohoto souboru, stejně jako feature flagy (ADR-137, ADR-139). Hodnoty drží modul vlastnící entitu
// ve sloupci custom svého schématu a před zápisem je ověří funkcí prepareCustomValues v transakci zápisu.

export const CUSTOM_ENTITIES = ['account', 'contact', 'lead', 'deal'] as const
export type CustomEntity = (typeof CUSTOM_ENTITIES)[number]
export const CUSTOM_FIELD_TYPES = ['text', 'long_text', 'number', 'money', 'date', 'datetime', 'boolean', 'picklist', 'multi_picklist', 'user', 'record'] as const
export type CustomFieldType = (typeof CUSTOM_FIELD_TYPES)[number]

export type CustomFieldOption = { code: string; label: string; label_translations: Record<string, string>; active: boolean }

export type CustomFieldDef = {
  id: string
  entity: CustomEntity
  key: string
  type: CustomFieldType
  label: string
  labelTranslations: Record<string, string>
  helpText: string | null
  helpTextTranslations: Record<string, string>
  required: boolean
  defaultValue: unknown
  personal: boolean
  status: 'active' | 'archived'
  position: number
  options: CustomFieldOption[]
  maxLength: number | null
  scale: number | null
  refEntity: CustomEntity | null
  // Pole spravované integrací: hodnotu zapisuje jen tento integrační klient (ADR-235).
  ownerClientId: string | null
  version: number
  createdAt: Date
  changedBy: string | null
  changedAt: Date | null
}

type Row = Selectable<Database['platform.custom_fields']>

function toDef(r: Row): CustomFieldDef {
  return {
    id: r.id,
    entity: r.entity as CustomEntity,
    key: r.key,
    type: r.type as CustomFieldType,
    label: r.label,
    labelTranslations: (r.label_translations ?? {}) as Record<string, string>,
    helpText: r.help_text,
    helpTextTranslations: (r.help_text_translations ?? {}) as Record<string, string>,
    required: r.required,
    defaultValue: r.default_value ?? null,
    personal: r.personal,
    status: r.status as 'active' | 'archived',
    position: r.position,
    options: ((r.options ?? []) as CustomFieldOption[]).map((o) => ({ code: o.code, label: o.label, label_translations: o.label_translations ?? {}, active: o.active !== false })),
    maxLength: r.max_length,
    scale: r.scale,
    refEntity: (r.ref_entity as CustomEntity | null) ?? null,
    ownerClientId: r.owner_client_id ?? null,
    version: r.version,
    createdAt: new Date(r.created_at),
    changedBy: r.changed_by,
    changedAt: r.changed_at ? new Date(r.changed_at) : null,
  }
}

// Pole v odpovědi API podle schématu CustomField.
export function customFieldView(d: CustomFieldDef) {
  return {
    id: d.id,
    entity: d.entity,
    key: d.key,
    type: d.type,
    label: d.label,
    label_translations: d.labelTranslations,
    help_text: d.helpText,
    help_text_translations: d.helpTextTranslations,
    required: d.required,
    default_value: d.defaultValue ?? null,
    personal: d.personal,
    status: d.status,
    position: d.position,
    options: d.options,
    max_length: d.maxLength,
    scale: d.scale,
    ref_entity: d.refEntity,
    owner_client_id: d.ownerClientId,
    version: d.version,
    created_at: d.createdAt.toISOString(),
    changed_by: d.changedBy,
    changed_at: d.changedAt ? d.changedAt.toISOString() : null,
  }
}

const byOrder = (a: CustomFieldDef, b: CustomFieldDef) => a.entity.localeCompare(b.entity) || a.position - b.position || a.key.localeCompare(b.key)

// Metadata přímo z databáze. forShare zamkne řádky metadat entity do konce transakce zápisu hodnot, takže souběžná změna
// metadat počká na jeho konec a další zápis už vidí nová metadata (ADR-197).
export async function loadCustomFields(db: Db | Tx, entity?: CustomEntity, forShare = false): Promise<CustomFieldDef[]> {
  let q = db.selectFrom('platform.custom_fields').selectAll()
  if (entity) q = q.where('entity', '=', entity)
  if (forShare) q = q.forShare()
  return (await q.execute()).map(toDef).sort(byOrder)
}

// Cache metadat v podu (ADR-136). Zneplatní ji posluchač změn nastavení, doba platnosti je jen pojistka. Zápis hodnot cache
// nepoužívá, čte metadata v transakci, takže cache ovlivňuje jen čtení schématu a katalog reportů.
export class CustomFieldCache {
  private cache: { at: number; defs: CustomFieldDef[] } | null = null
  private generation = 0
  constructor(
    private readonly db: Db,
    private readonly cacheSeconds = 60,
  ) {}

  async all(): Promise<CustomFieldDef[]> {
    if (this.cache && Date.now() - this.cache.at < this.cacheSeconds * 1000) return this.cache.defs
    const started = this.generation
    const at = Date.now()
    const defs = await loadCustomFields(this.db)
    // Načtení, které začalo před zneplatněním, výsledek do cache neuloží.
    if (started === this.generation) this.cache = { at, defs }
    return defs
  }

  invalidate() {
    this.generation += 1
    this.cache = null
  }
}

// ---------- limity a schéma hodnot ----------

export type CustomLimits = { maxPerEntity: number; maxOptions: number; textMax: number; longTextMax: number; valuesMaxBytes: number }

export async function customLimits(policies: Pick<PolicyReader, 'get'>): Promise<CustomLimits> {
  return {
    maxPerEntity: await policies.get<number>('custom_fields_max_per_entity'),
    maxOptions: await policies.get<number>('custom_field_max_options'),
    textMax: await policies.get<number>('custom_text_max_length'),
    longTextMax: await policies.get<number>('custom_long_text_max_length'),
    valuesMaxBytes: await policies.get<number>('custom_values_max_bytes'),
  }
}

const NUMBER_DIGITS = 18
const MONEY_PATTERN = '^-?\\d{1,16}\\.\\d{2}$'

export function textLimit(d: Pick<CustomFieldDef, 'type' | 'maxLength'>, limits: Pick<CustomLimits, 'textMax' | 'longTextMax'>): number {
  const policy = d.type === 'long_text' ? limits.longTextMax : limits.textMax
  return d.maxLength === null ? policy : Math.min(d.maxLength, policy)
}

// Schéma JSON Schema 2020-12 jedné nové hodnoty pole podle typu z metadat (ADR-196). Kontroly, které potřebují data (odkaz
// v rozsahu dat, aktivní uživatel, povolená měna, neaktivní volba), dělá prepareCustomValues.
export function customValueSchema(d: Pick<CustomFieldDef, 'type' | 'maxLength' | 'scale' | 'options'>, limits: Pick<CustomLimits, 'textMax' | 'longTextMax'>): Record<string, unknown> {
  switch (d.type) {
    case 'text':
    case 'long_text':
      return { type: 'string', minLength: 1, maxLength: textLimit(d, limits) }
    case 'number': {
      const scale = d.scale ?? 0
      return { type: 'string', pattern: scale > 0 ? `^-?\\d{1,${NUMBER_DIGITS}}(\\.\\d{1,${scale}})?$` : `^-?\\d{1,${NUMBER_DIGITS}}$` }
    }
    case 'money':
      return {
        type: 'object',
        required: ['amount', 'currency'],
        additionalProperties: false,
        properties: { amount: { type: 'string', pattern: MONEY_PATTERN }, currency: { type: 'string', pattern: '^[A-Z]{3}$' } },
      }
    case 'date':
      return { type: 'string', format: 'date' }
    case 'datetime':
      return { type: 'string', format: 'date-time' }
    case 'boolean':
      return { type: 'boolean' }
    case 'picklist':
      return { type: 'string', enum: d.options.map((o) => o.code) }
    case 'multi_picklist':
      return { type: 'array', minItems: 1, maxItems: Math.max(1, d.options.length), uniqueItems: true, items: { type: 'string', enum: d.options.map((o) => o.code) } }
    case 'user':
    case 'record':
      return { type: 'string', format: 'uuid' }
  }
}

// Smí zapisovatel novou hodnotu pole? Pole spravované integrací zapisuje jen jeho klient, uživatel ani jiný klient ne (ADR-235).
// writerClientId je id integračního klienta požadavku, u uživatele null.
export const canWriteField = (d: Pick<CustomFieldDef, 'ownerClientId'>, writerClientId: string | null) => d.ownerClientId === null || d.ownerClientId === writerClientId

// Schéma objektu custom pro zápis nových hodnot: aktivní pole, null hodnotu vymaže, jiný klíč neprojde. S writerClientId
// (undefined znamená bez ohledu na zapisovatele) vynechá pole spravovaná integrací, která zapisovatel zapsat nesmí.
export function customValuesSchema(defs: CustomFieldDef[], limits: CustomLimits, writerClientId?: string | null): Record<string, unknown> {
  const active = defs.filter((d) => d.status === 'active' && (writerClientId === undefined || canWriteField(d, writerClientId)))
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    properties: Object.fromEntries(active.map((d) => [d.key, { anyOf: [customValueSchema(d, limits), { type: 'null' }] }])),
    required: [],
  }
}

const ajv = new Ajv2020({ strict: false, allErrors: true })
addFormats.default(ajv)
const validators = new Map<string, ValidateFunction>()

function validatorFor(schema: Record<string, unknown>): ValidateFunction {
  const key = JSON.stringify(schema)
  let v = validators.get(key)
  if (!v) {
    // Schémata vznikají z metadat, která se mění zřídka. Strop chrání paměť podu před neomezeným růstem.
    if (validators.size > 1000) validators.clear()
    v = ajv.compile(schema)
    validators.set(key, v)
  }
  return v
}

// Chyby hodnoty s cestou custom.<klíč>, texty přes klíče api.schema (ADR-110).
export function validateCustomValue(d: CustomFieldDef, value: unknown, limits: CustomLimits, prefix = `custom.${d.key}`): FieldError[] {
  const v = validatorFor(customValueSchema(d, limits))
  return v(value) ? [] : formatErrors(v.errors, prefix)
}

// Hodnota v jednotném tvaru: okamžik v UTC, číslo bez úvodních nul, částka se dvěma desetinnými místy.
function normalize(d: CustomFieldDef, value: unknown): unknown {
  if (d.type === 'datetime') return new Date(value as string).toISOString()
  if (d.type === 'number') return (value as string).replace(/^(-?)0+(?=\d)/, '$1').replace(/^-0(\.0+)?$/, '0$1')
  if (d.type === 'money') {
    const m = value as { amount: string; currency: string }
    return { amount: fromCents(toCents(m.amount)), currency: m.currency }
  }
  if (d.type === 'record' || d.type === 'user') return (value as string).toLowerCase()
  return value
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

// ---------- ověření hodnot při zápisu ----------

// Odkaz na záznam pro zápis: id, která existují, jsou aktivní, v rozsahu dat uživatele a s oprávněním ke čtení entity.
export type RecordRefCheck = (entity: CustomEntity, ids: string[]) => Promise<Set<string>>
// Aktivní známí uživatelé z registru (ADR-138).
export type UserRefCheck = (ids: string[]) => Promise<Set<string>>

export type PrepareDeps = {
  db: Db | Tx
  policies: Pick<PolicyReader, 'get'>
  records: RecordRefCheck
  users: UserRefCheck
  // Integrační klient požadavku, u uživatele, importu a konverze null. Pole spravované integrací zapíše jen jeho klient (ADR-235).
  writerClientId?: string | null
}

export type PrepareResult = { values: Record<string, unknown>; changed: string[] }

// Ověří a sloučí zápis custom podle metadat entity v transakci zápisu (ADR-196, ADR-197). Pravidla:
// - neznámý klíč 422, archivované pole přijme jen hodnotu shodnou s uloženou,
// - hodnota shodná s uloženou se znovu neověřuje, změna metadat a politik tak nepůsobí zpětně,
// - create doplní výchozí hodnoty neuvedených aktivních polí a vynutí povinná pole, enforceRequired false jen pro založení
//   systémem (konverze leadu), kde uživatel hodnotu zadat nemohl,
// - update mění jen uvedená pole, null hodnotu vymaže a u povinného pole vrací 422.
export async function prepareCustomValues(
  deps: PrepareDeps,
  entity: CustomEntity,
  mode: 'create' | 'update',
  input: Record<string, unknown> | undefined,
  current: Record<string, unknown>,
  opts: { enforceRequired?: boolean } = {},
): Promise<PrepareResult> {
  const defs = await loadCustomFields(deps.db, entity, true)
  const byKey = new Map(defs.map((d) => [d.key, d]))
  const limits = await customLimits(deps.policies)
  const errors: FieldError[] = []
  const result: Record<string, unknown> = { ...current }
  const changed: string[] = []
  const users: { key: string; id: string }[] = []
  const records = new Map<CustomEntity, { key: string; id: string }[]>()
  const given = input ?? {}

  for (const [key, raw] of Object.entries(given)) {
    const d = byKey.get(key)
    const at = `custom.${key}`
    if (!d) {
      errors.push({ field: at, message: msg('api.custom_fields.nezname_pole') })
      continue
    }
    const stored = current[key]
    if (raw === null ? stored === undefined : stored !== undefined && same(raw, stored)) continue
    if (d.status === 'archived') {
      errors.push({ field: at, message: msg('api.custom_fields.pole_je_archivovane') })
      continue
    }
    // Hodnotu shodnou s uloženou přijme od kohokoli (formulář posílá celé custom), změnu jen od vlastníka pole (ADR-235).
    if (!canWriteField(d, deps.writerClientId ?? null)) {
      errors.push({ field: at, message: msg('api.custom_fields.pole_spravuje_integrace') })
      continue
    }
    if (raw === null) {
      if (d.required) errors.push({ field: at, message: msg('api.custom_fields.povinne_pole') })
      else {
        delete result[key]
        changed.push(key)
      }
      continue
    }
    const valueErrors = validateCustomValue(d, raw, limits)
    if (valueErrors.length) {
      errors.push(...valueErrors)
      continue
    }
    const value = normalize(d, raw)
    if (stored !== undefined && same(value, stored)) continue
    if (d.type === 'picklist' || d.type === 'multi_picklist') {
      const before = new Set(Array.isArray(stored) ? stored : stored !== undefined ? [stored] : [])
      const codes = (Array.isArray(value) ? value : [value]) as string[]
      const inactive = codes.filter((c) => !before.has(c) && !d.options.find((o) => o.code === c)?.active)
      if (inactive.length) {
        errors.push({ field: at, message: msg('api.custom_fields.volba_neni_aktivni', { codes: inactive }) })
        continue
      }
    }
    if (d.type === 'money') {
      const m = value as { currency: string }
      const allowed = await deps.policies.get<string[]>('allowed_currencies')
      if (!allowed.includes(m.currency)) {
        errors.push({ field: `${at}.currency`, message: msg('api.custom_fields.mena_neni_povolena', { currency: m.currency, allowed }) })
        continue
      }
    }
    if (d.type === 'user') users.push({ key, id: value as string })
    if (d.type === 'record') records.set(d.refEntity!, [...(records.get(d.refEntity!) ?? []), { key, id: value as string }])
    result[key] = value
    changed.push(key)
  }

  if (mode === 'create') {
    for (const d of defs) {
      if (d.status !== 'active' || d.key in given) continue
      if (d.defaultValue !== null && d.defaultValue !== undefined) {
        result[d.key] = d.defaultValue
        changed.push(d.key)
      }
    }
    if (opts.enforceRequired !== false) {
      for (const d of defs) {
        if (d.status === 'active' && d.required && result[d.key] === undefined && !errors.some((e) => e.field === `custom.${d.key}`)) {
          errors.push({ field: `custom.${d.key}`, message: msg('api.custom_fields.povinne_pole') })
        }
      }
    }
  }

  if (users.length) {
    const active = await deps.users([...new Set(users.map((u) => u.id))])
    for (const u of users) if (!active.has(u.id)) errors.push({ field: `custom.${u.key}`, message: msg('api.platform.uzivatel_neni_aktivni') })
  }
  for (const [target, refs] of records) {
    const ok = await deps.records(target, [...new Set(refs.map((r) => r.id))])
    for (const r of refs) if (!ok.has(r.id)) errors.push({ field: `custom.${r.key}`, message: msg('api.custom_fields.zaznam_neexistuje_nebo_neni') })
  }

  if (!errors.length) {
    // Velikost všech hodnot. Zápis, který velikost nezvětší, projde i nad stropem, politika nepůsobí zpětně (ADR-197).
    const size = Buffer.byteLength(JSON.stringify(result))
    if (size > limits.valuesMaxBytes && size > Buffer.byteLength(JSON.stringify(current))) {
      errors.push({ field: 'custom', message: msg('api.custom_fields.hodnoty_jsou_prilis_velke', { max: limits.valuesMaxBytes }) })
    }
  }
  if (errors.length) throw problems.validation(errors)
  return { values: result, changed }
}

// Klíče polí s příznakem osobního údaje včetně archivovaných, pro výmaz (ADR-198). Archivace hodnoty nemaže, proto je výmaz
// musí najít i u archivovaného pole.
export async function personalCustomKeys(db: Db | Tx, entity: CustomEntity): Promise<string[]> {
  const rows = await db.selectFrom('platform.custom_fields').select('key').where('entity', '=', entity).where('personal', '=', true).execute()
  return rows.map((r) => r.key)
}

// Výraz SQL, který z JSONB sloupce custom odebere uvedené klíče, pro výmaz osobních hodnot ve vlastním schématu modulu.
export function withoutKeys(column: string, keys: string[]) {
  return sql<string>`${sql.ref(column)} - ${keys}::text[]`
}

// ---------- správa metadat (volá modul nastavení) ----------

export type CustomFieldInput = {
  entity?: CustomEntity
  key?: string
  type?: CustomFieldType
  label?: string
  label_translations?: Record<string, string>
  help_text?: string | null
  help_text_translations?: Record<string, string>
  required?: boolean
  default_value?: unknown
  personal?: boolean
  status?: 'active' | 'archived'
  position?: number
  options?: { code: string; label: string; label_translations?: Record<string, string>; active?: boolean }[]
  max_length?: number | null
  scale?: number | null
  ref_entity?: CustomEntity | null
  owner_client_id?: string | null
}

export type CustomFieldChange = 'created' | 'updated' | 'archived' | 'restored'

const PICKLISTS: CustomFieldType[] = ['picklist', 'multi_picklist']

// Pravidla tvaru metadat podle typu. Chyby jako 422 s cestou pole těla.
function shapeErrors(d: CustomFieldDef, limits: CustomLimits): FieldError[] {
  const errors: FieldError[] = []
  const isPick = PICKLISTS.includes(d.type)
  if (isPick && d.options.length < 1) errors.push({ field: 'options', message: msg('api.custom_fields.ciselnik_bez_voleb') })
  if (!isPick && d.options.length) errors.push({ field: 'options', message: msg('api.custom_fields.volby_jen_u_ciselniku') })
  if (d.options.length > limits.maxOptions) errors.push({ field: 'options', message: msg('api.custom_fields.prilis_mnoho_voleb', { max: limits.maxOptions }) })
  const codes = new Set<string>()
  d.options.forEach((o, i) => {
    if (codes.has(o.code)) errors.push({ field: `options.${i}.code`, message: msg('api.custom_fields.kod_volby_se_opakuje') })
    codes.add(o.code)
  })
  if (d.type === 'record' && !d.refEntity) errors.push({ field: 'ref_entity', message: msg('api.custom_fields.odkaz_bez_entity') })
  if (d.type !== 'record' && d.refEntity) errors.push({ field: 'ref_entity', message: msg('api.custom_fields.entita_jen_u_odkazu') })
  if (d.type !== 'number' && d.scale !== null) errors.push({ field: 'scale', message: msg('api.custom_fields.mista_jen_u_cisla') })
  if (d.type !== 'text' && d.type !== 'long_text' && d.maxLength !== null) errors.push({ field: 'max_length', message: msg('api.custom_fields.delka_jen_u_textu') })
  if ((d.type === 'text' || d.type === 'long_text') && d.maxLength !== null) {
    const policy = d.type === 'long_text' ? limits.longTextMax : limits.textMax
    if (d.maxLength > policy) errors.push({ field: 'max_length', message: msg('api.custom_fields.delka_nad_politikou', { max: policy }) })
  }
  if (d.defaultValue !== null && d.defaultValue !== undefined) {
    if (d.type === 'user' || d.type === 'record') errors.push({ field: 'default_value', message: msg('api.custom_fields.vychozi_hodnota_nejde') })
    else {
      const valueErrors = validateCustomValue(d, d.defaultValue, limits, 'default_value')
      errors.push(...valueErrors)
      if (!valueErrors.length && isPick) {
        const inactive = (Array.isArray(d.defaultValue) ? d.defaultValue : [d.defaultValue]).filter((c) => !d.options.find((o) => o.code === c)?.active)
        if (inactive.length) errors.push({ field: 'default_value', message: msg('api.custom_fields.volba_neni_aktivni', { codes: inactive }) })
      }
    }
  }
  if (d.status === 'archived' && d.required) errors.push({ field: 'required', message: msg('api.custom_fields.archivovane_nemuze_byt_povinne') })
  // Pole spravované integrací nesmí být povinné ani mít výchozí hodnotu, uživatel by jinak záznam nezaložil nebo by hodnotu
  // vyplnil někdo jiný než vlastník (ADR-235).
  if (d.ownerClientId !== null && d.required) errors.push({ field: 'required', message: msg('api.custom_fields.spravovane_nemuze_byt_povinne') })
  if (d.ownerClientId !== null && d.defaultValue !== null && d.defaultValue !== undefined) errors.push({ field: 'default_value', message: msg('api.custom_fields.spravovane_bez_vychozi_hodnoty') })
  return errors
}

async function activeCount(tx: Tx, entity: CustomEntity): Promise<number> {
  const r = await tx.selectFrom('platform.custom_fields').select((eb) => eb.fn.countAll<string>().as('n')).where('entity', '=', entity).where('status', '=', 'active').executeTakeFirstOrThrow()
  return Number(r.n)
}

const options = (list: CustomFieldInput['options']): CustomFieldOption[] =>
  (list ?? []).map((o) => ({ code: o.code, label: o.label, label_translations: o.label_translations ?? {}, active: o.active !== false }))

// Nové pole. Klíč je v entitě jedinečný navždy, souběžné založení stejného klíče skončí 409 podle jedinečného indexu.
export async function createCustomField(tx: Tx, b: CustomFieldInput, actorId: string, policies: Pick<PolicyReader, 'get'>): Promise<CustomFieldDef> {
  const limits = await customLimits(policies)
  const entity = b.entity!
  // Zámek počtu polí entity: souběžná založení se seřadí, takže strop nepřekročí ani dvě naráz.
  await sql`SELECT pg_advisory_xact_lock(815200100, ${CUSTOM_ENTITIES.indexOf(entity)})`.execute(tx)
  const draft: CustomFieldDef = {
    id: randomUUID(),
    entity,
    key: b.key!,
    type: b.type!,
    label: b.label!,
    labelTranslations: b.label_translations ?? {},
    helpText: b.help_text ?? null,
    helpTextTranslations: b.help_text_translations ?? {},
    required: b.required ?? false,
    defaultValue: b.default_value ?? null,
    personal: b.personal ?? false,
    status: 'active',
    position: b.position ?? 0,
    options: options(b.options),
    maxLength: b.max_length ?? null,
    scale: b.type === 'number' ? (b.scale ?? 0) : (b.scale ?? null),
    refEntity: b.ref_entity ?? null,
    ownerClientId: b.owner_client_id ?? null,
    version: 1,
    createdAt: new Date(),
    changedBy: actorId,
    changedAt: new Date(),
  }
  const errors = shapeErrors(draft, limits)
  if ((await activeCount(tx, entity)) >= limits.maxPerEntity) errors.push({ field: 'entity', message: msg('api.custom_fields.prilis_mnoho_poli', { max: limits.maxPerEntity }) })
  if (errors.length) throw problems.validation(errors)
  const row = await tx
    .insertInto('platform.custom_fields')
    .values({
      id: draft.id,
      entity,
      key: draft.key,
      type: draft.type,
      label: draft.label,
      label_translations: JSON.stringify(draft.labelTranslations),
      help_text: draft.helpText,
      help_text_translations: JSON.stringify(draft.helpTextTranslations),
      required: draft.required,
      default_value: draft.defaultValue === null ? null : JSON.stringify(draft.defaultValue),
      personal: draft.personal,
      status: 'active',
      position: draft.position,
      options: JSON.stringify(draft.options),
      max_length: draft.maxLength,
      scale: draft.scale,
      ref_entity: draft.refEntity,
      owner_client_id: draft.ownerClientId,
      version: 1,
      created_by: actorId,
      changed_by: actorId,
      changed_at: draft.changedAt!,
    })
    .returningAll()
    .executeTakeFirstOrThrow()
    .catch((e) => {
      if (e?.code === '23505') throw problems.conflict(msg('api.custom_fields.klic_uz_existuje'))
      throw e
    })
  await settingsChanged(tx, 'custom_fields')
  return toDef(row)
}

// Změna metadat (ADR-197). Pravidla změn: typ jen text na long_text, scale jen zvýšit, ref_entity a klíč nikdy, personal jen
// zapnout, volby jen přidat, přejmenovat nebo deaktivovat. Řádek se zamkne, takže změna počká na rozběhnuté zápisy hodnot,
// které metadata entity čtou se sdíleným zámkem.
export async function updateCustomField(
  tx: Tx,
  id: string,
  b: CustomFieldInput,
  ifMatch: number | null,
  actorId: string,
  policies: Pick<PolicyReader, 'get'>,
): Promise<{ def: CustomFieldDef; changed: string[]; change: CustomFieldChange }> {
  const row = await tx.selectFrom('platform.custom_fields').selectAll().where('id', '=', id).forUpdate().executeTakeFirst()
  if (!row) throw problems.notFound()
  requireVersion(ifMatch, row.version)
  const before = toDef(row)
  const limits = await customLimits(policies)
  const errors: FieldError[] = []
  const next: CustomFieldDef = { ...before }
  if (b.type !== undefined && b.type !== before.type) {
    if (before.type === 'text' && b.type === 'long_text') next.type = 'long_text'
    else errors.push({ field: 'type', message: msg('api.custom_fields.zmena_typu_nejde', { from: before.type, to: b.type }) })
  }
  if (b.label !== undefined) next.label = b.label
  if (b.label_translations !== undefined) next.labelTranslations = b.label_translations
  if (b.help_text !== undefined) next.helpText = b.help_text
  if (b.help_text_translations !== undefined) next.helpTextTranslations = b.help_text_translations
  if (b.required !== undefined) next.required = b.required
  if (b.default_value !== undefined) next.defaultValue = b.default_value
  if (b.position !== undefined) next.position = b.position
  if (b.personal !== undefined) {
    if (before.personal && !b.personal) errors.push({ field: 'personal', message: msg('api.custom_fields.osobni_udaj_nejde_vypnout') })
    else next.personal = b.personal
  }
  if (b.max_length !== undefined) next.maxLength = b.max_length
  if (b.scale !== undefined) {
    if (before.type === 'number' && (b.scale ?? 0) < (before.scale ?? 0)) errors.push({ field: 'scale', message: msg('api.custom_fields.mista_jen_zvysit') })
    else next.scale = b.scale
  }
  if (b.options !== undefined) {
    const incoming = options(b.options)
    const missing = before.options.filter((o) => !incoming.some((n) => n.code === o.code)).map((o) => o.code)
    if (missing.length) errors.push({ field: 'options', message: msg('api.custom_fields.volbu_nejde_odebrat', { codes: missing }) })
    next.options = incoming
  }
  if (b.status !== undefined) next.status = b.status
  if (b.owner_client_id !== undefined) next.ownerClientId = b.owner_client_id
  if (next.status === 'archived' && b.required === undefined) next.required = false
  errors.push(...shapeErrors(next, limits))
  if (before.status === 'archived' && next.status === 'active') {
    await sql`SELECT pg_advisory_xact_lock(815200100, ${CUSTOM_ENTITIES.indexOf(before.entity)})`.execute(tx)
    if ((await activeCount(tx, before.entity)) >= limits.maxPerEntity) errors.push({ field: 'status', message: msg('api.custom_fields.prilis_mnoho_poli', { max: limits.maxPerEntity }) })
  }
  if (errors.length) throw problems.validation(errors)
  const columns: [keyof CustomFieldDef, string][] = [
    ['type', 'type'], ['label', 'label'], ['labelTranslations', 'label_translations'], ['helpText', 'help_text'], ['helpTextTranslations', 'help_text_translations'],
    ['required', 'required'], ['defaultValue', 'default_value'], ['personal', 'personal'], ['status', 'status'], ['position', 'position'],
    ['options', 'options'], ['maxLength', 'max_length'], ['scale', 'scale'], ['ownerClientId', 'owner_client_id'],
  ]
  const changed = columns.filter(([k]) => !same(before[k] ?? null, next[k] ?? null)).map(([, c]) => c)
  if (!changed.length) return { def: before, changed, change: 'updated' }
  const updated = await tx
    .updateTable('platform.custom_fields')
    .set({
      type: next.type,
      label: next.label,
      label_translations: JSON.stringify(next.labelTranslations),
      help_text: next.helpText,
      help_text_translations: JSON.stringify(next.helpTextTranslations),
      required: next.required,
      default_value: next.defaultValue === null || next.defaultValue === undefined ? null : JSON.stringify(next.defaultValue),
      personal: next.personal,
      status: next.status,
      position: next.position,
      options: JSON.stringify(next.options),
      max_length: next.maxLength,
      scale: next.scale,
      owner_client_id: next.ownerClientId,
      version: before.version + 1,
      changed_by: actorId,
      changed_at: new Date(),
    })
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow()
  await settingsChanged(tx, 'custom_fields')
  const change: CustomFieldChange = before.status !== next.status ? (next.status === 'archived' ? 'archived' : 'restored') : 'updated'
  return { def: toDef(updated), changed, change }
}

export async function getCustomField(db: Db | Tx, id: string): Promise<CustomFieldDef | null> {
  const row = await db.selectFrom('platform.custom_fields').selectAll().where('id', '=', id).executeTakeFirst()
  return row ? toDef(row) : null
}

// ---------- kontext požadavku ----------

// Vlastní pole v kontextu požadavku (ADR-196). prepare ověří zápis a zaznamená, že obsluha hodnoty ověřila, aby platforma
// po operaci s x-custom-fields poznala, že se neověřené hodnoty neuložily.
export type CustomFieldsContext = {
  definitions(entity?: CustomEntity): Promise<CustomFieldDef[]>
  // Popisky odkazovaných záznamů jen v rozsahu dat a s oprávněním ke čtení entity, jinak restricted (ADR-192, ADR-198).
  refLabels(entity: CustomEntity, ids: string[]): Promise<Map<string, LookupLabel>>
  // V režimu update zapíše změny hodnot do historie vlastních polí záznamu recordId v téže transakci (ADR-207). Úprava bez
  // recordId je chyba obsluhy, ne vstupu, proto vyhodí chybu serveru.
  prepare(entity: CustomEntity, mode: 'create' | 'update', input: Record<string, unknown> | undefined, current: Record<string, unknown>, opts?: { enforceRequired?: boolean; recordId?: string }): Promise<PrepareResult>
  // Hodnoty, které by pole entity přijala jako novou hodnotu, a klíče odmítnutých, pro přenos při konverzi leadu (ADR-203).
  filterValid(entity: CustomEntity, values: Record<string, unknown>): Promise<{ accepted: Record<string, unknown>; rejected: string[] }>
}

export function customFieldsContext(cache: CustomFieldCache, deps: PrepareDeps & { labels: CustomFieldsContext['refLabels']; actorId: string }, prepared: Set<CustomEntity>): CustomFieldsContext {
  const actorType = deps.writerClientId ? 'client' : 'user'
  return {
    refLabels: deps.labels,
    async definitions(entity) {
      const all = await cache.all()
      return entity ? all.filter((d) => d.entity === entity) : all
    },
    async prepare(entity, mode, input, current, opts) {
      if (mode === 'update' && !opts?.recordId) throw new Error(`Úprava vlastních polí ${entity} bez id záznamu nezapíše historii`)
      const r = await prepareCustomValues(deps, entity, mode, input, current, opts)
      if (mode === 'update') await recordCustomValueChanges(deps.db, { entity, recordId: opts!.recordId!, changes: changesBetween(current, r.values, r.changed), source: 'user', actorId: deps.actorId, actorType })
      prepared.add(entity)
      return r
    },
    filterValid: (entity, values) => filterCustomValues(deps, entity, values),
  }
}

// Hodnoty, které by pole entity přijala jako novou hodnotu, a klíče odmítnutých (konverze leadu ADR-203, import ADR-204).
// Každá hodnota se ověří samostatně stejnou funkcí jako zápis, aby jedna nepřijatá hodnota nezahodila ostatní.
export async function filterCustomValues(deps: PrepareDeps, entity: CustomEntity, values: Record<string, unknown>): Promise<{ accepted: Record<string, unknown>; rejected: string[] }> {
  const accepted: Record<string, unknown> = {}
  const rejected: string[] = []
  for (const [key, value] of Object.entries(values)) {
    try {
      const r = await prepareCustomValues(deps, entity, 'update', { [key]: value }, {})
      if (key in r.values) accepted[key] = r.values[key]
    } catch (e) {
      if (e instanceof ProblemError && e.status === 422) rejected.push(key)
      else throw e
    }
  }
  return { accepted, rejected }
}

// Kontrola a popisky odkazů na záznamy z popisků modulů, které entitu vlastní (ReportLookup, ADR-183). Záznam bez oprávnění ke
// čtení entity nebo mimo rozsah dat je restricted a pro zápis neprojde, stejně jako neexistující nebo neaktivní (ADR-198).
export function recordRefResolvers(lookups: Map<string, ReportLookup>, db: Db | Tx, principal: Principal, owners: () => Promise<string[] | null>) {
  const labels = async (entity: CustomEntity, ids: string[]): Promise<Map<string, LookupLabel>> => {
    const lookup = lookups.get(entity)
    if (!lookup || !ids.length) return new Map()
    if (lookup.permission && !principal.has(lookup.permission)) return new Map(ids.map((id) => [id, { label: null, restricted: true }]))
    return lookup.labels(db, ids, await owners())
  }
  const records: RecordRefCheck = async (entity, ids) => {
    const lookup = lookups.get(entity)
    if (!lookup?.active || !ids.length) return new Set()
    const found = await labels(entity, ids)
    const active = await lookup.active(db, ids)
    return new Set(ids.filter((id) => found.has(id) && !found.get(id)!.restricted && active.has(id)))
  }
  return { labels, records }
}

// Aktivní známí uživatelé z registru pro odkaz na uživatele (ADR-138).
export async function activeUserIds(db: Db | Tx, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set()
  const rows = await db.selectFrom('platform.users').select('id').where('id', 'in', ids).where('active', '=', true).execute()
  return new Set(rows.map((r) => r.id))
}

// Názvy změněných polí pro audit: místo custom klíče změněných vlastních polí, bez hodnot (ADR-198).
export function withCustomFields(fields: string[], customChanged: string[]): string[] {
  return [...fields.filter((f) => f !== 'custom'), ...customChanged.map((k) => `custom.${k}`)]
}

// ---------- sloučení duplicit (ADR-205) ----------

export type MergeChoice = 'survivor' | 'merged'

// Hodnoty vlastních polí přeživšího po sloučení. Bez volby dostane přeživší hodnotu sloučeného záznamu u každého pole, které
// sám nemá (stejně jako pevná pole podle ADR-68), s volbou rozhoduje uživatel u jednotlivých polí. Hodnoty se kopírují
// uložené, bez nového ověření, protože sloučení nezadává nové údaje (ADR-201). Volba neznámého pole nebo pole bez hodnoty
// u obou záznamů vrací 422 u custom_fields.<klíč>. Výsledek nad custom_values_max_bytes, který velikost přeživšího zvětší,
// vrací 422 u custom_fields, protože politika chrání velikost záznamu i při sloučení.
export async function mergeCustomValues(
  db: Db | Tx,
  policies: Pick<PolicyReader, 'get'>,
  entity: CustomEntity,
  survivor: Record<string, unknown>,
  merged: Record<string, unknown>,
  choices: Record<string, MergeChoice> = {},
): Promise<{ values: Record<string, unknown>; changed: string[] }> {
  const defs = await loadCustomFields(db, entity, true)
  const known = new Set(defs.map((d) => d.key))
  const errors: FieldError[] = []
  for (const key of Object.keys(choices)) {
    if (!known.has(key)) errors.push({ field: `custom_fields.${key}`, message: msg('api.custom_fields.nezname_pole') })
    else if (survivor[key] === undefined && merged[key] === undefined) errors.push({ field: `custom_fields.${key}`, message: msg('api.dedupe.pole_nema_hodnotu') })
  }
  if (errors.length) throw problems.validation(errors)
  const values: Record<string, unknown> = { ...survivor }
  for (const key of new Set([...Object.keys(survivor), ...Object.keys(merged)])) {
    const choice = choices[key]
    if (choice === 'merged') {
      if (merged[key] === undefined) delete values[key]
      else values[key] = merged[key]
    } else if (choice === undefined && survivor[key] === undefined && merged[key] !== undefined) values[key] = merged[key]
  }
  const changed = [...new Set([...Object.keys(survivor), ...Object.keys(values)])].filter((k) => !same(survivor[k], values[k]))
  if (changed.length) {
    const max = await policies.get<number>('custom_values_max_bytes')
    const size = Buffer.byteLength(JSON.stringify(values))
    if (size > max && size > Buffer.byteLength(JSON.stringify(survivor))) throw problems.validation([{ field: 'custom_fields', message: msg('api.custom_fields.hodnoty_jsou_prilis_velke', { max }) }])
  }
  return { values, changed }
}
