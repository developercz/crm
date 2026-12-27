import { flattenRecord, violatedRules, type Condition, type ConditionField, type RuleOperation } from '@crm/conditions'
import type { CustomField, EffectivePageLayout, PageLayoutSection, RecordField, ValidationRuleSet } from '../../api/types'
import { localized } from '../../i18n/I18n'

// Rozložení detailu a formulářů (ADR-202) a okamžitá zpětná vazba validačních pravidel (ADR-200) bez React komponent.

// Klíč sekce vestavěného rozložení a rozložení před načtením.
const BUILTIN_SECTION = 'details'

export type PlacedItem = { field: string; required: boolean }
export type PlacedSection = { key: string; label: string; columns: 1 | 2; items: PlacedItem[] }

// Sekce rozložení s poli, která stránka umí ukázat. Standardní pole bez vykreslení stránka nezná (například pole jen
// pro založení na detailu), vlastní pole bez metadat neexistuje. Povinná pole API (create_required), která rozložení
// nemá, se ukážou v první sekci, protože bez nich by založení vždy selhalo. Vlastní pole, která rozložení nezná, vrací
// zvlášť pro sekci Další údaje.
export function placeFields(
  layout: Pick<EffectivePageLayout, 'sections'> | undefined,
  known: readonly string[],
  custom: readonly CustomField[],
  locale: string,
  alwaysShown: readonly string[] = [],
): { sections: PlacedSection[]; unplacedCustom: CustomField[] } {
  const knownSet = new Set(known)
  const customByKey = new Map(custom.map((f) => [`custom.${f.key}`, f]))
  const sections: PlacedSection[] = layout
    ? layout.sections.map((s: PageLayoutSection) => ({
        key: s.key,
        label: localized(s.label, s.label_translations, locale),
        columns: s.columns === 2 ? 2 : 1,
        items: s.fields.filter((f) => knownSet.has(f.field) || customByKey.has(f.field)).map((f) => ({ field: f.field, required: f.required === true })),
      }))
    : [{ key: BUILTIN_SECTION, label: '', columns: 2, items: known.map((field) => ({ field, required: false })) }]
  const placed = new Set(sections.flatMap((s) => s.items.map((i) => i.field)))
  const missing = alwaysShown.filter((k) => knownSet.has(k) && !placed.has(k))
  if (missing.length) {
    if (!sections.length) sections.push({ key: BUILTIN_SECTION, label: '', columns: 2, items: [] })
    sections[0]!.items.push(...missing.map((field) => ({ field, required: false })))
  }
  const unplacedCustom = custom.filter((f) => !placed.has(`custom.${f.key}`))
  return { sections: sections.filter((s) => s.items.length > 0), unplacedCustom }
}

// Klíče vlastních polí, která rozložení označuje jako povinná ve formuláři (jen v UI, ADR-202).
export const layoutRequiredCustom = (sections: PlacedSection[]) =>
  new Set(sections.flatMap((s) => s.items.filter((i) => i.required && i.field.startsWith('custom.')).map((i) => i.field.slice('custom.'.length))))

export const conditionFields = (fields: readonly RecordField[]): ConditionField[] => fields.map((f) => ({ key: f.key, type: f.type, ...(f.values ? { values: f.values } : {}) }))

// Záznam po zápisu z formuláře: uložený stav, změny a vlastní pole sloučená s uloženými (null hodnotu maže).
export function afterWrite(before: Record<string, unknown> | null, payload: Record<string, unknown>): Record<string, unknown> {
  const { custom, ...rest } = payload as { custom?: Record<string, unknown> }
  const merged: Record<string, unknown> = { ...((before?.custom as Record<string, unknown> | undefined) ?? {}) }
  for (const [k, v] of Object.entries(custom ?? {})) {
    if (v === null) delete merged[k]
    else merged[k] = v
  }
  return { ...(before ?? {}), ...rest, custom: merged }
}

// Chyby porušených pravidel podle cesty pole se stejným textem, jaký vrátí API v jazyce uživatele.
export function ruleErrors(
  set: ValidationRuleSet | undefined,
  fields: readonly RecordField[] | undefined,
  operation: RuleOperation,
  before: Record<string, unknown> | null,
  after: Record<string, unknown>,
  locale: string,
): Record<string, string> {
  if (!set || !fields || !set.rules.length) return {}
  const rules = set.rules.map((r) => ({ ...r, condition: r.condition as Condition, operations: r.operations as RuleOperation[] }))
  const violated = violatedRules(rules, operation, conditionFields(fields), flattenRecord(after), before ? flattenRecord(before) : null, { today: set.today })
  const out: Record<string, string> = {}
  for (const r of violated) out[r.error_field] ??= localizedPrimary(r.message, r.message_translations, locale)
  return out
}

// Překlad konfigurovaného textu se stejným výběrem jako API: jazyk, primární jazyk, jinak základní hodnota.
export function localizedPrimary(base: string, translations: Record<string, string> | undefined, locale: string): string {
  if (translations?.[locale]) return translations[locale]
  const primary = locale.split('-')[0]
  const match = Object.keys(translations ?? {}).find((k) => k.split('-')[0] === primary)
  return match ? translations![match]! : base
}
