import type { Tx } from '../../platform/db.js'
import type { PolicyReader } from '../../platform/policies.js'
import { activeUserIds, filterCustomValues, loadCustomFields, type CustomEntity, type CustomFieldDef } from '../../platform/custom-fields.js'
import { CUSTOM_TARGET, type CustomFieldMapping, type CustomObject, type MappingDocument } from './mapping.js'

// Převod vlastností zdroje na vlastní pole (ADR-204). Adaptér vrací surové hodnoty jako text, modul import je převede podle
// typu cílového pole a ověří stejnou funkcí jako zápis z API (filterCustomValues). Hodnotu, kterou převést nejde nebo kterou
// cílové pole nepřijme, převod vynechá a vrátí kód problému bez hodnoty, záznam se převede bez ní.

export type CustomTarget = { mapping: CustomFieldMapping; def: CustomFieldDef }
export type CustomPlan = Map<CustomObject, CustomTarget[]>

// Plán mapování z metadat v okamžiku zpracování stránky. Pole, které mezitím zaniklo nebo bylo archivováno, se vynechá
// s problémem až u hodnoty, protože ho ověří filterCustomValues.
export async function customPlan(tx: Tx, mapping: MappingDocument): Promise<CustomPlan> {
  const plan: CustomPlan = new Map()
  if (!mapping.custom_fields.length) return plan
  const defs = await loadCustomFields(tx)
  for (const m of mapping.custom_fields) {
    const def = defs.find((d) => d.entity === CUSTOM_TARGET[m.object] && d.key === m.field_key)
    if (!def) continue
    plan.set(m.object, [...(plan.get(m.object) ?? []), { mapping: m, def }])
  }
  return plan
}

// Vlastnosti zdroje, které má adaptér přečíst navíc, podle druhu záznamu.
export function customProperties(mapping: MappingDocument): Partial<Record<CustomObject, string[]>> {
  const out: Partial<Record<CustomObject, string[]>> = {}
  for (const m of mapping.custom_fields) out[m.object] = [...new Set([...(out[m.object] ?? []), m.source_property])]
  return out
}

export type Converted = { value: unknown } | { code: string } | { deferred: true }

// Desetinné číslo s tečkou nebo čárkou, bez mezer, zaokrouhlené polovinou nahoru na scale míst. Neplatné null.
export function toDecimal(raw: string, scale: number): string | null {
  const s = raw.replace(/[\s\u00a0]/g, '').replace(',', '.')
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s)
  if (!m) return null
  const sign = m[1] === '-' ? -1n : 1n
  const frac = (m[3] ?? '').padEnd(scale + 1, '0')
  let units = BigInt(m[2]!) * 10n ** BigInt(scale) + BigInt(scale ? frac.slice(0, scale) : '0')
  if (Number(frac[scale]) >= 5) units += 1n
  const factor = 10n ** BigInt(scale)
  const whole = units / factor
  const rest = units % factor
  const text = scale ? `${whole}.${rest.toString().padStart(scale, '0')}` : `${whole}`
  return units === 0n ? text : sign < 0n ? `-${text}` : text
}

// Čas zdroje jako milisekundy Unix (HubSpot) nebo ISO 8601 (Salesforce).
function toTime(raw: string): Date | null {
  const d = /^\d{10,}$/.test(raw) ? new Date(Number(raw)) : new Date(raw)
  return Number.isNaN(d.getTime()) ? null : d
}

const TRUE = ['true', 'yes', '1']
const FALSE = ['false', 'no', '0']

function code(target: CustomTarget, raw: string): string | null {
  const mapped = target.mapping.value_map?.find((v) => v.source_value === raw)?.code
  if (mapped) return mapped
  return target.def.options.some((o) => o.code === raw) ? raw : null
}

export type ConvertContext = {
  currency: string | null
  owners: MappingDocument['owners']
  // Záznam zdroje cílové entity podle původu: id v CRM, deferred u záznamu, který by založila dřívější stránka zkušebního
  // běhu, nebo null, když ho import nepřevedl.
  record(entity: CustomEntity, sourceId: string): Promise<string | 'deferred' | null>
}

export async function convertValue(target: CustomTarget, raw: string, c: ConvertContext): Promise<Converted> {
  const d = target.def
  switch (d.type) {
    case 'text':
    case 'long_text':
      return { value: raw }
    case 'number': {
      const v = toDecimal(raw, d.scale ?? 0)
      return v === null ? { code: 'api.import.hodnota_nejde_prevest' } : { value: v }
    }
    case 'money': {
      const amount = toDecimal(raw, 2)
      if (amount === null) return { code: 'api.import.hodnota_nejde_prevest' }
      if (!c.currency) return { code: 'api.import.nepodporovana_mena' }
      return { value: { amount, currency: c.currency } }
    }
    case 'date': {
      if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return { value: raw }
      const t = toTime(raw)
      return t ? { value: t.toISOString().slice(0, 10) } : { code: 'api.import.hodnota_nejde_prevest' }
    }
    case 'datetime': {
      const t = toTime(raw)
      return t ? { value: t.toISOString() } : { code: 'api.import.hodnota_nejde_prevest' }
    }
    case 'boolean': {
      const v = raw.toLowerCase()
      if (TRUE.includes(v)) return { value: true }
      if (FALSE.includes(v)) return { value: false }
      return { code: 'api.import.hodnota_nejde_prevest' }
    }
    case 'picklist': {
      const v = code(target, raw)
      return v === null ? { code: 'api.import.hodnota_neni_v_ciselniku' } : { value: v }
    }
    case 'multi_picklist': {
      const parts = [...new Set(raw.split(';').map((x) => x.trim()).filter(Boolean))]
      const codes = parts.map((p) => code(target, p))
      // Vícenásobná hodnota se převede celá, nebo vůbec, aby záznam nenesl jen část výběru ze zdroje.
      if (!codes.length || codes.some((x) => x === null)) return { code: 'api.import.hodnota_neni_v_ciselniku' }
      return { value: [...new Set(codes as string[])] }
    }
    case 'user': {
      const user = c.owners.find((o) => o.source_owner_id === raw)?.user_id
      return user ? { value: user } : { code: 'api.import.vlastnik_nemapovany' }
    }
    case 'record': {
      const id = await c.record(d.refEntity!, raw)
      if (id === 'deferred') return { deferred: true }
      return id ? { value: id } : { code: 'api.import.zaznam_odkazu_nenalezen' }
    }
  }
}

export type CustomIssue = { field: string; code: string }

// Hodnoty vlastních polí záznamu zdroje. Prázdná hodnota zdroje pole nevyplní. Výchozí hodnoty polí import nedoplňuje,
// protože by převedeným historickým záznamům přisoudil údaj, který ve zdroji nebyl, a povinnost nevynucuje (ADR-197, ADR-204).
export async function customValues(
  tx: Tx,
  policies: Pick<PolicyReader, 'get'>,
  targets: CustomTarget[] | undefined,
  raw: Record<string, string | null> | undefined,
  c: ConvertContext,
  verifiedRecords: Set<string>,
): Promise<{ values: Record<string, unknown>; issues: CustomIssue[] }> {
  const issues: CustomIssue[] = []
  if (!targets?.length || !raw) return { values: {}, issues }
  const converted: Record<string, unknown> = {}
  for (const t of targets) {
    const v = raw[t.mapping.source_property]
    if (v === null || v === undefined || v === '') continue
    const r = await convertValue(t, v, c)
    if ('code' in r) issues.push({ field: `custom.${t.def.key}`, code: r.code })
    else if ('value' in r) converted[t.def.key] = r.value
  }
  const entity = targets[0]!.def.entity
  const { accepted, rejected } = await filterCustomValues(
    { db: tx, policies, records: async (_e, ids) => new Set(ids.filter((id) => verifiedRecords.has(id))), users: (ids) => activeUserIds(tx, ids) },
    entity,
    converted,
  )
  for (const key of rejected) issues.push({ field: `custom.${key}`, code: 'api.import.hodnota_pole_neprevedena' })
  return { values: accepted, issues }
}
