import type { CustomField, CustomFieldOption, CustomValue, CustomValues, CustomValuesInput } from '../../api/types'
import { localized, type I18n } from '../../i18n/I18n'

// Vlastní pole ve formulářích a na detailu (ADR-196, ADR-199). Pravidla zápisu odpovídají API se stejnými cestami chyb
// (custom.<klíč>) a stejnými klíči textů, takže chyba z klienta i z API se ukáže u téhož pole. Kontroly, které potřebují
// data (rozsah dat odkazu, aktivní uživatel, velikost všech hodnot), dělá jen API.

export const fieldName = (key: string) => `custom.${key}`

export type Limits = { text_max_length: number; long_text_max_length: number }

// Pole ve formuláři: aktivní v pořadí position. Archivovaná pole formulář neukazuje, API jejich hodnoty zachová.
export const formFields = (fields: CustomField[]) => fields.filter((f) => f.status === 'active' && f.writable !== false).sort((a, b) => a.position - b.position || a.key.localeCompare(b.key))

// Aktivní pole pro rozložení formuláře včetně polí jen ke čtení, aby je rozložení umístilo a formulář je ukázal (ADR-202, ADR-235).
export const layoutFields = (fields: CustomField[]) => fields.filter((f) => f.status === 'active').sort((a, b) => a.position - b.position || a.key.localeCompare(b.key))

// Aktivní pole spravovaná integrací, která uživatel nezapíše (ADR-235). Formulář je ukáže jen ke čtení a do zápisu je nedá.
export const readOnlyFields = (fields: CustomField[]) => fields.filter((f) => f.status === 'active' && f.writable === false).sort((a, b) => a.position - b.position || a.key.localeCompare(b.key))

// Pole na detailu: aktivní a archivovaná s uloženou hodnotou.
export const detailFields = (fields: CustomField[], values: CustomValues | undefined) =>
  fields.filter((f) => f.status === 'active' || (values && values[f.key] !== undefined)).sort((a, b) => a.position - b.position || a.key.localeCompare(b.key))

export const fieldLabel = (f: Pick<CustomField, 'label' | 'label_translations'>, locale: string) => localized(f.label, f.label_translations, locale)
export const optionLabel = (o: CustomFieldOption, locale: string) => localized(o.label, o.label_translations, locale)

export function textLimit(f: CustomField, limits: Limits): number {
  const policy = f.type === 'long_text' ? limits.long_text_max_length : limits.text_max_length
  return f.max_length === null ? policy : Math.min(f.max_length, policy)
}

// Volby pro výběr: aktivní a k nim neaktivní volby, které záznam už nese, aby formulář ukázal skutečnou hodnotu.
export function selectableOptions(f: CustomField, current: CustomValue | undefined): CustomFieldOption[] {
  const held = new Set(Array.isArray(current) ? current.map(String) : current !== undefined ? [String(current)] : [])
  return f.options.filter((o) => o.active !== false || held.has(o.code))
}

type Error = { key: string; params?: Record<string, string | number> }
type Read = { value: CustomValue | null } | { error: Error }

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

// Hodnota jednoho pole z dat formuláře v tvaru API. Prázdné pole je null.
export function readField(f: CustomField, data: FormData, i18n: I18n): Read {
  const name = fieldName(f.key)
  const raw = (n = name) => String(data.get(n) ?? '').trim()
  switch (f.type) {
    case 'text':
    case 'long_text':
    case 'date':
    case 'picklist':
    case 'user':
    case 'record':
      return { value: raw() || null }
    case 'number': {
      const s = raw()
      if (!s) return { value: null }
      const v = i18n.parseDecimal(s, { maxFraction: f.scale ?? 0, negative: true })
      return v === null ? { error: { key: 'custom_fields.number_invalid', params: { scale: f.scale ?? 0 } } } : { value: v }
    }
    case 'money': {
      const s = raw(`${name}.amount`)
      if (!s) return { value: null }
      const negative = s.startsWith('-') || s.startsWith('\u2212')
      const v = i18n.parseAmount(negative ? s.replace(/^[-\u2212]\s*/, '') : s)
      if (v === null) return { error: { key: 'custom_fields.amount_invalid' } }
      return { value: { amount: negative && !/^0\.00$/.test(v) ? `-${v}` : v, currency: raw(`${name}.currency`) } }
    }
    case 'datetime': {
      const s = raw()
      return { value: s ? i18n.instant(s) : null }
    }
    case 'boolean': {
      const s = raw()
      return { value: s === '' ? null : s === 'true' }
    }
    case 'multi_picklist': {
      const values = data.getAll(name).map(String).filter(Boolean)
      return { value: values.length ? values : null }
    }
  }
}

export type Collected = { custom: CustomValuesInput | undefined; errors: Record<string, string> }

// Zápis vlastních polí z formuláře. Založení pošle vyplněná pole a vynutí povinná, úprava jen změněná pole a null u vymazaného,
// povinné pole nejde vymazat. Bez změny vlastních polí vrací custom undefined, takže PATCH je vůbec nenese.
// Pole povinné podle rozložení (layoutRequired) musí mít hodnotu při založení i úpravě, protože je to jen pravidlo obrazovky
// a nehlídá ho API (ADR-202).
export function collectCustom(fields: CustomField[], data: FormData, i18n: I18n, limits: Limits, current?: CustomValues, layoutRequired?: ReadonlySet<string>): Collected {
  const errors: Record<string, string> = {}
  const out: CustomValuesInput = {}
  for (const f of formFields(fields)) {
    const name = fieldName(f.key)
    const read = readField(f, data, i18n)
    if ('error' in read) {
      errors[name] = i18n.t(read.error.key, read.error.params)
      continue
    }
    const value = read.value
    const before = current?.[f.key]
    if (value === null && layoutRequired?.has(f.key)) {
      errors[name] = i18n.t('api.custom_fields.povinne_pole')
      continue
    }
    if (current && same(value, before)) continue
    if (value === null) {
      if (f.required && (!current || before !== undefined)) errors[name] = i18n.t('api.custom_fields.povinne_pole')
      else if (current && before !== undefined) out[f.key] = null
      continue
    }
    if ((f.type === 'text' || f.type === 'long_text') && typeof value === 'string' && value.length > textLimit(f, limits)) {
      errors[name] = i18n.t('custom_fields.too_long', { max: textLimit(f, limits) })
      continue
    }
    out[f.key] = value
  }
  return { custom: Object.keys(out).length ? out : undefined, errors }
}

// Text hodnoty na detailu přes formátovače jazyka uživatele (ADR-180). Odkazy na uživatele a záznamy převádí volající.
export function displayValue(f: CustomField, value: CustomValue | undefined, i18n: I18n): string {
  if (value === undefined || value === null) return '—'
  switch (f.type) {
    case 'number':
      return i18n.number(String(value), { maxFraction: f.scale ?? 0 })
    case 'money': {
      const m = value as { amount: string; currency: string }
      return i18n.money(m.amount, m.currency)
    }
    case 'date':
      return i18n.date(String(value))
    case 'datetime':
      return i18n.dateTime(String(value))
    case 'boolean':
      return i18n.t('custom_fields.bool', { value: String(value) })
    case 'picklist': {
      const o = f.options.find((x) => x.code === value)
      return o ? optionLabel(o, i18n.locale) : String(value)
    }
    case 'multi_picklist':
      return i18n.list((value as string[]).map((c) => {
        const o = f.options.find((x) => x.code === c)
        return o ? optionLabel(o, i18n.locale) : c
      }))
    default:
      return String(value)
  }
}

// Hodnota pole jako výchozí text formuláře v zápisu jazyka uživatele.
export function inputValue(f: CustomField, value: CustomValue | undefined, i18n: I18n): string {
  if (value === undefined || value === null) return ''
  if (f.type === 'number') return i18n.decimalInput(String(value))
  if (f.type === 'datetime') return i18n.zonedInput(String(value))
  if (f.type === 'boolean') return String(value)
  return String(value)
}
