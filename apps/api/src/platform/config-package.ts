import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import type { Db, Tx } from './db.js'
import type { RequestContext } from './modules.js'
import { formatErrors } from './contract.js'
import { msg, problems, type FieldError } from './problem.js'

// Balíček konfigurace mezi prostředími (ADR-211). Formát je verzovaný a popisuje ho JSON Schema 2020-12
// v docs/config/config-package.v1.schema.json. Položka má stabilní klíč nezávislý na id prostředí a odkazy mezi položkami
// vedou přes klíče. Data záznamů, osobní údaje, tajemství, uživatelé a jejich role, kurzy ani audit v balíčku nikdy nejsou.

export const CONFIG_FORMAT = 'crm-config-package'
export const CONFIG_FORMAT_VERSION = 1

export type ConfigStatus = 'active' | 'archived'
export type ConfigItem = { key: string; status: ConfigStatus; data: Record<string, unknown> }
export type ConfigSkip = { key: string; reason: ConfigSkipReason }
// Proč položka v balíčku není: odkaz na data prostředí (uživatel, tým, záznam, subjekt), chybějící oprávnění exportujícího
// nebo viditelnost jiná než firemní. Důvod je kód, nikdy hodnota.
export type ConfigSkipReason = 'environment_reference' | 'forbidden' | 'not_company'

// Převod id na stabilní klíč a zpět pro odkazy mezi položkami, které vlastní jiný modul, například fáze pipeline
// v podmínce validačního pravidla nebo ve filtru reportu. Dodává ho modul, který položku vlastní.
export type ConfigRefResolver = {
  kind: string
  toKeys(db: Db | Tx, ids: string[]): Promise<Map<string, string>>
  toIds(db: Db | Tx, keys: string[]): Promise<Map<string, string>>
}

export type ConfigRefs = {
  toKey(kind: string, id: string): Promise<string | null>
  toId(kind: string, key: string): Promise<string | null>
}

// Druh položky konfigurace, který dodává modul vlastnící data (ADR-211). Modul čte a zapisuje jen svoje schéma
// a zápis jde přes jeho vlastní operace se stejnou validací, auditem a událostmi jako ruční změna v nastavení.
export type ConfigKind = {
  kind: string
  // Pořadí aplikace, menší dřív. Odkazovaná položka se zapíše dřív než položka, která na ni odkazuje.
  order: number
  // Operace, jejíž oprávnění a viditelnost potřebuje exportující. Bez oprávnění se druh vynechá s důvodem forbidden.
  readOperation: string
  // Druh, jehož položky jde archivovat. Položku, kterou nejde archivovat, import mimo balíček ponechá beze změny.
  archivable: boolean
  export(ctx: RequestContext, refs: ConfigRefs): Promise<{ items: ConfigItem[]; skipped: ConfigSkip[] }>
  // Zápis přidané nebo změněné položky. current je stav v cíli ve tvaru balíčku, nebo null. note je strojový odkaz
  // na import (config-import:<id>) pro důvod změny v auditu, kde ho operace vyžaduje.
  apply(ctx: RequestContext, item: ConfigItem, current: ConfigItem | null, refs: ConfigRefs, note: string): Promise<void>
  archive?(ctx: RequestContext, current: ConfigItem, note: string): Promise<void>
  // Změna, kterou pravidla druhu zakazují (například změna typu vlastního pole podle ADR-197). Vrací kódy důvodů.
  incompatible?(current: ConfigItem, next: ConfigItem): string[]
  // Citlivá část změny, kvůli které aplikace vyžaduje schválení druhou osobou (ADR-78). Vrací názvy oprávnění.
  sensitive?(ctx: RequestContext, current: ConfigItem | null, next: ConfigItem | null): string[]
  // Pořadí položek uvnitř druhu, menší dřív, například rozšiřovaný kalendář před kalendářem, který ho rozšiřuje.
  rank?(item: ConfigItem): number
  // Popisek pro náhled rozdílů, bez osobních údajů.
  label(item: ConfigItem): string
}

export type RegisteredConfigKind = ConfigKind & { module: string }

// Kanonický JSON: klíče objektů seřazené, pole v daném pořadí, bez undefined. Na něm stojí otisk položky i balíčku.
export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`
}

export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

export function itemFingerprint(item: Pick<ConfigItem, 'status' | 'data'>): string {
  return sha256(canonical({ status: item.status, data: item.data }))
}

export type ConfigChange = { path: string; before: unknown; after: unknown }

// Změny mezi dvěma hodnotami po cestách (a.b.0.c). Pole se stejnou délkou se porovnají po prvcích, jinak celé.
export function diffValues(before: unknown, after: unknown, path = ''): ConfigChange[] {
  if (canonical(before) === canonical(after)) return []
  const isObj = (v: unknown) => v !== null && typeof v === 'object' && !Array.isArray(v)
  if (isObj(before) && isObj(after)) {
    const b = before as Record<string, unknown>
    const a = after as Record<string, unknown>
    const keys = [...new Set([...Object.keys(b), ...Object.keys(a)])].sort()
    return keys.flatMap((k) => diffValues(b[k], a[k], path ? `${path}.${k}` : k))
  }
  if (Array.isArray(before) && Array.isArray(after) && before.length === after.length) {
    return before.flatMap((v, i) => diffValues(v, after[i], path ? `${path}.${i}` : String(i)))
  }
  return [{ path: path || '(položka)', before: before ?? null, after: after ?? null }]
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v)

// Odkaz na jinou položku konfigurace v datech balíčku. Nahrazuje id prostředí stabilním klíčem odkazované položky.
export type ConfigRefValue = { $ref: string; key: string }
const isRefValue = (v: unknown): v is ConfigRefValue => v !== null && typeof v === 'object' && !Array.isArray(v) && typeof (v as ConfigRefValue).$ref === 'string' && typeof (v as ConfigRefValue).key === 'string'

// Převod id odkazované položky na odkaz s klíčem. Neznámé id vrací null a volající položku nepřenese.
export async function toRefValue(refs: ConfigRefs, kind: string, id: unknown): Promise<ConfigRefValue | null> {
  if (typeof id !== 'string') return null
  const key = await refs.toKey(kind, id)
  return key === null ? null : { $ref: kind, key }
}

// Nahradí odkazy s klíčem id v cílovém prostředí. Odkaz na položku, která v cíli není, vrátí 422 s cestou.
export async function resolveRefValues(value: unknown, refs: ConfigRefs, path: string): Promise<unknown> {
  if (isRefValue(value)) {
    const id = await refs.toId(value.$ref, value.key)
    if (id === null) throw problems.validation([{ field: path, message: msg('api.config.odkaz_nenalezen', { kind: value.$ref, key: value.key }) }])
    return id
  }
  if (Array.isArray(value)) return Promise.all(value.map((v, i) => resolveRefValues(v, refs, `${path}.${i}`)))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) out[k] = await resolveRefValues(v, refs, path ? `${path}.${k}` : k)
    return out
  }
  return value
}

// Hodnota obsahuje id ve tvaru UUID kdekoli uvnitř. Odkaz na data prostředí (uživatel, tým, záznam, subjekt) má vždy tvar UUID,
// proto se položka s takovou hodnotou nepřenáší, pokud ji druh nepřevedl na klíč.
export function containsUuid(value: unknown): boolean {
  if (isUuid(value)) return true
  if (isRefValue(value)) return false
  if (Array.isArray(value)) return value.some(containsUuid)
  if (value !== null && typeof value === 'object') return Object.values(value).some(containsUuid)
  return false
}

// Závislosti modulu config z nasazení: ověření schématem, verze kontraktu a název prostředí v exportu.
export type ConfigPackageDeps = { validate: PackageValidator; contractVersion: string; environment: string | null }

// Ověření balíčku schématem z repozitáře. Neplatný balíček se nepřijme a nic se neuloží.
export type PackageValidator = (pkg: unknown) => FieldError[]

export function packageValidator(schemaPath: string): PackageValidator {
  const ajv = new Ajv2020({ allErrors: true, strict: false })
  addFormats.default(ajv)
  const validate: ValidateFunction = ajv.compile(JSON.parse(readFileSync(schemaPath, 'utf8')))
  return (pkg) => (validate(pkg) ? [] : formatErrors(validate.errors, 'package'))
}

// Verze kontraktu ve tvaru major.minor.patch. Balíček z novější verze kontraktu cíl nepřijme, protože by mohl obsahovat
// vlastnosti, kterým nerozumí. Starší verze projde, protože kontrakt se mění jen aditivně.
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}
