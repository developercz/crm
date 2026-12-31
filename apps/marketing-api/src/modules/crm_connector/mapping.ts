import type { AttributeType, AttributeValue, CrmType } from '../audience/index.js'
import type { ConditionFieldType, CustomFieldInfo, RecordFieldInfo } from './client.js'

// Mapování polí CRM na atributy odběratele (ADR-265 až ADR-267). Katalog polí s posouzením osobních údajů a minimalizace,
// převod typů a kódy varování. Hodnota se nikdy neloguje ani neukládá jinak než jako převedený atribut.

export type NotMappableReason = 'subscriber_address' | 'not_needed_for_email' | 'free_text' | 'synced_separately' | 'managed_by_marketing' | 'archived' | 'unsupported_type'

export type CatalogField = {
  key: string
  source: 'standard' | 'custom'
  crm_type: ConditionFieldType
  custom_type: string | null
  label: string | null
  label_translations: Record<string, string>
  personal: boolean
  archived: boolean
  mappable: boolean
  not_mappable_reason: NotMappableReason | null
  target_types: AttributeType[]
}

export const WARNING_CODES = ['text_too_long', 'not_a_number', 'number_out_of_range', 'other_currency', 'not_a_boolean', 'not_a_date', 'not_a_datetime', 'list_too_long', 'unexpected_type'] as const
export type WarningCode = (typeof WARNING_CODES)[number]

// Standardní pole kontaktu a leadu podle x-record-fields kontraktu CRM, která Marketing zná. CRM u standardních polí
// příznak osobního údaje nenese, proto ho určuje Marketing. Pole, které tu není (nové pole CRM), je osobní údaj
// a jde mapovat jen s výslovným potvrzením (fail-closed). Pole bez důvodu k mapování mají důvod not_mappable.
type StandardRule = { personal: boolean; notMappable?: NotMappableReason }
const STANDARD: Record<CrmType, Record<string, StandardRule>> = {
  contact: {
    first_name: { personal: true },
    last_name: { personal: true },
    email: { personal: true, notMappable: 'subscriber_address' },
    phone: { personal: true, notMappable: 'not_needed_for_email' },
    preferred_locale: { personal: false, notMappable: 'synced_separately' },
    account_id: { personal: false },
    master_source: { personal: false },
    owner_id: { personal: false },
    status: { personal: false },
    legal_entity_id: { personal: false },
    updated_at: { personal: false },
  },
  lead: {
    first_name: { personal: true },
    last_name: { personal: true },
    // Název firmy leadu může být jménem podnikající fyzické osoby, proto osobní údaj.
    company_name: { personal: true },
    email: { personal: true, notMappable: 'subscriber_address' },
    phone: { personal: true, notMappable: 'not_needed_for_email' },
    disqualification_note: { personal: true, notMappable: 'free_text' },
    preferred_locale: { personal: false, notMappable: 'synced_separately' },
    source: { personal: false },
    first_response_due_at: { personal: false },
    owner_id: { personal: false },
    disqualification_reason_code: { personal: false },
    status: { personal: false },
    legal_entity_id: { personal: false },
    updated_at: { personal: false },
  },
}

// Převody podle typu pole CRM. Text jde převést i na číslo, logickou hodnotu a datum, neplatná hodnota je varování.
export const TARGETS: Record<ConditionFieldType, AttributeType[]> = {
  string: ['string', 'number', 'boolean', 'date', 'datetime'],
  enum: ['string'],
  multi_enum: ['string_list'],
  boolean: ['boolean', 'string'],
  number: ['number', 'string'],
  money: ['number'],
  date: ['date', 'string'],
  datetime: ['datetime', 'string'],
  ref: ['string'],
  user: ['string'],
}

export function buildCatalog(entity: CrmType, recordFields: RecordFieldInfo[], customFields: CustomFieldInfo[]): CatalogField[] {
  const custom = new Map(customFields.map((f) => [f.key, f]))
  const out: CatalogField[] = []
  for (const f of recordFields) {
    if (f.source === 'standard') {
      const rule = STANDARD[entity][f.key] ?? { personal: true }
      const reason: NotMappableReason | null = !f.type ? 'unsupported_type' : (rule.notMappable ?? (f.archived ? 'archived' : null))
      out.push({ key: f.key, source: 'standard', crm_type: f.type ?? 'string', custom_type: null, label: null, label_translations: {}, personal: rule.personal, archived: f.archived, mappable: !reason, not_mappable_reason: reason, target_types: reason ? [] : TARGETS[f.type!] })
      continue
    }
    const key = f.key.replace(/^custom\./, '')
    const meta = custom.get(key)
    const archived = f.archived || meta?.archived === true
    let reason: NotMappableReason | null = null
    if (!f.type) reason = 'unsupported_type'
    else if (meta?.type === 'long_text') reason = 'free_text'
    // Pole spravované integrací, které Marketing smí zapsat, spravuje Marketing sám (skóre a stav předání, ADR-230).
    // Mapování zpět by vytvořilo smyčku a druhého vlastníka hodnoty (ADR-224).
    else if (meta?.ownerClientId && meta.writable) reason = 'managed_by_marketing'
    else if (archived) reason = 'archived'
    out.push({
      key: f.key,
      source: 'custom',
      crm_type: f.type ?? 'string',
      custom_type: meta?.type ?? null,
      label: meta?.label ?? null,
      label_translations: meta?.labelTranslations ?? {},
      // Vlastní pole bez metadat ve schématu je osobní údaj (fail-closed).
      personal: meta ? meta.personal : true,
      archived,
      mappable: !reason,
      not_mappable_reason: reason,
      target_types: reason ? [] : TARGETS[f.type!],
    })
  }
  return out
}

// Hodnota pole ze záznamu CRM. Vlastní pole jsou v objektu custom pod klíčem bez předpony.
export function fieldValue(raw: Record<string, unknown>, key: string): unknown {
  if (key.startsWith('custom.')) {
    const custom = raw.custom
    return custom && typeof custom === 'object' ? (custom as Record<string, unknown>)[key.slice(7)] : undefined
  }
  return raw[key]
}

export type Converted = { kind: 'value'; value: AttributeValue } | { kind: 'empty' } | { kind: 'rejected'; code: WarningCode }

const TEXT_MAX = 1000
const LIST_MAX = 100
const LIST_ITEM_MAX = 200
const DECIMAL = /^-?\d+(\.\d+)?$/
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/
const DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/

const rejected = (code: WarningCode): Converted => ({ kind: 'rejected', code })

function validDate(s: string): boolean {
  const m = DATE.exec(s)
  if (!m) return false
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])))
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3])
}

// Desetinné číslo z CRM (řetězec) na číslo atributu jen bez ztráty: nejvýš 15 platných číslic.
function decimal(s: string): Converted {
  if (!DECIMAL.test(s)) return rejected('not_a_number')
  const digits = s.replace(/^-/, '').replace('.', '').replace(/^0+/, '').replace(/0+$/, '')
  const n = Number(s)
  if (digits.length > 15 || !Number.isFinite(n)) return rejected('number_out_of_range')
  return { kind: 'value', value: n }
}

// Převod hodnoty pole CRM na typ atributu. Prázdná hodnota (null, chybějící pole, prázdný text a seznam) je empty,
// hodnota, kterou nejde převést, je rejected s kódem varování (ADR-267).
export function convert(value: unknown, source: ConditionFieldType, target: AttributeType, currency: string | null): Converted {
  if (value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0)) return { kind: 'empty' }
  switch (target) {
    case 'string': {
      if (typeof value === 'boolean') return { kind: 'value', value: String(value) }
      if (typeof value === 'number' && Number.isFinite(value)) return { kind: 'value', value: String(value) }
      if (typeof value !== 'string') return rejected('unexpected_type')
      return value.length > TEXT_MAX ? rejected('text_too_long') : { kind: 'value', value }
    }
    case 'number': {
      if (source === 'money') {
        if (typeof value !== 'object' || Array.isArray(value)) return rejected('unexpected_type')
        const m = value as { amount?: unknown; currency?: unknown }
        if (typeof m.amount !== 'string' || typeof m.currency !== 'string') return rejected('unexpected_type')
        if (m.currency !== currency) return rejected('other_currency')
        return decimal(m.amount)
      }
      if (typeof value === 'number') return Number.isFinite(value) ? decimal(String(value)) : rejected('number_out_of_range')
      if (typeof value !== 'string') return rejected('unexpected_type')
      return decimal(value.trim())
    }
    case 'boolean': {
      if (typeof value === 'boolean') return { kind: 'value', value }
      if (typeof value !== 'string') return rejected('unexpected_type')
      const v = value.trim().toLowerCase()
      return v === 'true' ? { kind: 'value', value: true } : v === 'false' ? { kind: 'value', value: false } : rejected('not_a_boolean')
    }
    case 'date': {
      if (typeof value !== 'string') return rejected('unexpected_type')
      return validDate(value.trim()) ? { kind: 'value', value: value.trim() } : rejected('not_a_date')
    }
    case 'datetime': {
      if (typeof value !== 'string') return rejected('unexpected_type')
      const v = value.trim()
      if (!DATETIME.test(v) || !validDate(v.slice(0, 10))) return rejected('not_a_datetime')
      const t = new Date(v)
      return Number.isNaN(t.getTime()) ? rejected('not_a_datetime') : { kind: 'value', value: t.toISOString() }
    }
    case 'string_list': {
      if (!Array.isArray(value) || !value.every((x) => typeof x === 'string')) return rejected('unexpected_type')
      return value.length > LIST_MAX || value.some((x) => x.length > LIST_ITEM_MAX) ? rejected('list_too_long') : { kind: 'value', value: [...value] }
    }
  }
}
