import type { CustomField, CustomFieldCreate, CustomFieldEntity, CustomFieldType, CustomFieldUpdate, CustomValue } from '../../api/types'

// Pravidla editoru vlastního pole se stejnými cestami chyb a klíči textů jako API (ADR-197). Kontroly, které potřebují
// data nebo politiky (strop polí a voleb, jedinečnost klíče, registrované jazyky), dělá API.

export const ENTITIES: CustomFieldEntity[] = ['account', 'contact', 'lead', 'deal']
export const TYPES: CustomFieldType[] = ['text', 'long_text', 'number', 'money', 'date', 'datetime', 'boolean', 'picklist', 'multi_picklist', 'user', 'record']
export const PICKLISTS: CustomFieldType[] = ['picklist', 'multi_picklist']

export type OptionDraft = { code: string; label: string; label_translations: Record<string, string>; active: boolean; stored: boolean }

export type Draft = {
  entity: CustomFieldEntity
  key: string
  type: CustomFieldType
  label: string
  label_translations: Record<string, string>
  help_text: string
  required: boolean
  personal: boolean
  position: number
  options: OptionDraft[]
  max_length: string
  scale: string
  ref_entity: CustomFieldEntity | null
  default_value: CustomValue | null
  // Pole spravované integrací: zapisuje jen tento integrační klient (ADR-235).
  owner_client_id: string | null
}

export function newDraft(entity: CustomFieldEntity): Draft {
  return { entity, key: '', type: 'text', label: '', label_translations: {}, help_text: '', required: false, personal: false, position: 0, options: [], max_length: '', scale: '', ref_entity: null, default_value: null, owner_client_id: null }
}

export function draftOf(f: CustomField): Draft {
  return {
    entity: f.entity,
    key: f.key,
    type: f.type,
    label: f.label,
    label_translations: { ...f.label_translations },
    help_text: f.help_text ?? '',
    required: f.required,
    personal: f.personal,
    position: f.position,
    options: f.options.map((o) => ({ code: o.code, label: o.label, label_translations: { ...(o.label_translations ?? {}) }, active: o.active !== false, stored: true })),
    max_length: f.max_length === null ? '' : String(f.max_length),
    scale: f.scale === null ? '' : String(f.scale),
    ref_entity: (f.ref_entity as CustomFieldEntity | null) ?? null,
    default_value: (f.default_value as CustomValue | null) ?? null,
    owner_client_id: f.owner_client_id ?? null,
  }
}

// Povolené typy při úpravě: typ se nemění, jen text jde převést na dlouhý text (ADR-197).
export const allowedTypes = (f: CustomField | null): CustomFieldType[] => (f === null ? TYPES : f.type === 'text' ? ['text', 'long_text'] : [f.type])

export type RuleError = { field: string; key: string; params?: Record<string, string | number> }

const KEY = /^[a-z][a-z0-9_]{0,39}$/
const CODE = /^[a-z0-9][a-z0-9_]{0,49}$/

export function draftErrors(d: Draft, existing: CustomField | null): RuleError[] {
  const errors: RuleError[] = []
  if (!existing && !KEY.test(d.key)) errors.push({ field: 'key', key: 'custom_fields.key_invalid' })
  if (!d.label.trim()) errors.push({ field: 'label', key: 'custom_fields.label_required' })
  if (PICKLISTS.includes(d.type)) {
    if (!d.options.length) errors.push({ field: 'options', key: 'api.custom_fields.ciselnik_bez_voleb' })
    const seen = new Set<string>()
    d.options.forEach((o, i) => {
      if (!CODE.test(o.code)) errors.push({ field: `options.${i}.code`, key: 'custom_fields.option_code_invalid' })
      else if (seen.has(o.code)) errors.push({ field: `options.${i}.code`, key: 'api.custom_fields.kod_volby_se_opakuje' })
      seen.add(o.code)
      if (!o.label.trim()) errors.push({ field: `options.${i}.label`, key: 'custom_fields.label_required' })
    })
  }
  if (d.type === 'record' && !d.ref_entity) errors.push({ field: 'ref_entity', key: 'api.custom_fields.odkaz_bez_entity' })
  if ((d.type === 'text' || d.type === 'long_text') && d.max_length && !/^[1-9]\d{0,5}$/.test(d.max_length)) errors.push({ field: 'max_length', key: 'custom_fields.max_length_invalid' })
  if (d.type === 'number' && d.scale && !/^[0-6]$/.test(d.scale)) errors.push({ field: 'scale', key: 'custom_fields.scale_invalid' })
  if (existing?.type === 'number' && Number(d.scale || 0) < (existing.scale ?? 0)) errors.push({ field: 'scale', key: 'api.custom_fields.mista_jen_zvysit' })
  if (d.default_value !== null && (d.type === 'user' || d.type === 'record')) errors.push({ field: 'default_value', key: 'api.custom_fields.vychozi_hodnota_nejde' })
  // Pole spravované integrací nesmí být povinné ani mít výchozí hodnotu, stejně jako API (ADR-235).
  if (d.owner_client_id && d.required) errors.push({ field: 'required', key: 'api.custom_fields.spravovane_nemuze_byt_povinne' })
  if (d.owner_client_id && d.default_value !== null) errors.push({ field: 'default_value', key: 'api.custom_fields.spravovane_bez_vychozi_hodnoty' })
  return errors
}

const options = (d: Draft) => (PICKLISTS.includes(d.type) ? d.options.map((o) => ({ code: o.code, label: o.label.trim(), label_translations: o.label_translations, active: o.active })) : [])
const translations = (t: Record<string, string>) => Object.fromEntries(Object.entries(t).filter(([, v]) => v.trim()).map(([k, v]) => [k, v.trim()]))

export function toCreate(d: Draft): CustomFieldCreate {
  return {
    entity: d.entity,
    key: d.key,
    type: d.type,
    label: d.label.trim(),
    label_translations: translations(d.label_translations),
    help_text: d.help_text.trim() || null,
    required: d.required,
    personal: d.personal,
    position: d.position,
    options: options(d),
    ...(d.type === 'text' || d.type === 'long_text' ? { max_length: d.max_length ? Number(d.max_length) : null } : {}),
    ...(d.type === 'number' ? { scale: Number(d.scale || 0) } : {}),
    ...(d.type === 'record' ? { ref_entity: d.ref_entity } : {}),
    default_value: d.default_value,
    owner_client_id: d.owner_client_id,
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

// Změna jen změněných vlastností, aby audit a událost nesly jen to, co admin opravdu změnil.
export function toUpdate(d: Draft, f: CustomField): CustomFieldUpdate {
  const c = toCreate(d)
  const out: CustomFieldUpdate = {}
  if (d.type !== f.type) out.type = d.type
  if (c.label !== f.label) out.label = c.label
  if (!same(c.label_translations, f.label_translations)) out.label_translations = c.label_translations!
  if ((c.help_text ?? null) !== f.help_text) out.help_text = c.help_text ?? null
  if (c.required !== f.required) out.required = c.required!
  if (c.personal !== f.personal) out.personal = c.personal!
  if (c.position !== f.position) out.position = c.position!
  if (PICKLISTS.includes(d.type) && !same(c.options, f.options.map((o) => ({ code: o.code, label: o.label, label_translations: o.label_translations ?? {}, active: o.active !== false })))) out.options = c.options!
  if ((d.type === 'text' || d.type === 'long_text') && (c.max_length ?? null) !== f.max_length) out.max_length = c.max_length ?? null
  if (d.type === 'number' && (c.scale ?? null) !== f.scale) out.scale = c.scale ?? null
  if (!same(c.default_value, f.default_value)) out.default_value = c.default_value ?? null
  if ((d.owner_client_id ?? null) !== (f.owner_client_id ?? null)) out.owner_client_id = d.owner_client_id
  return out
}
