import type { Schemas } from '../../api/client'
import type { I18n } from '../../i18n/I18n'

// Pravidla editoru mapování polí CRM (ADR-266). Rozhoduje API, web jen předvyplní a pojmenuje.
export type Entity = Schemas['CrmFieldEntity']

// Klíč atributu z klíče pole: bez předpony custom, jen povolené znaky a nejvýš 40 znaků jako v kontraktu.
export function defaultAttributeKey(fieldKey: string): string {
  const base = fieldKey
    .replace(/^custom\./, '')
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .replace(/^[^a-z]+/, '')
    .slice(0, 40)
  return base.length >= 2 ? base : `pole_${base}`.slice(0, 40)
}

// Popisek pole: vlastní pole z CRM v jazyce uživatele, standardní z katalogu textů webu, neznámé standardní pole klíčem.
export function fieldLabel(i18n: I18n, entity: Entity, key: string, field: Schemas['CrmField'] | undefined): string {
  if (field?.source === 'custom') return field.label_translations[i18n.locale] ?? field.label ?? key
  const textKey = `web.crm_field.${entity}_${key}`
  return i18n.has(textKey) ? i18n.t(textKey) : key
}

export function previewSummary(p: Schemas['MappingPreview']) {
  return { sampled: p.sampled, accepted: p.accepted, empty: p.empty, rejected: p.rejected.records, byCode: Object.entries(p.rejected.by_code).sort(([a], [b]) => a.localeCompare(b)) }
}
