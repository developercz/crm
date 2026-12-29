import type { CustomField, CustomFieldCreate, CustomFieldEntity, CustomFieldHistoryEntry, CustomFieldUpdate, CustomValue, CustomValues, CustomValuesInput } from '../src/api/types'
import { apiProblem, forbidden, type FieldText } from './problem'

// Vlastní pole ukázky (ADR-196 až ADR-199). Pravidla zápisu metadat i hodnot odpovídají API se stejnými cestami chyb
// a klíči textů (apps/api/src/platform/custom-fields.ts), aby ukázka a testy webu chybu zobrazily jako skutečné API.
// Ve vzorových datech je číselník Obor u firmy a osobní údaj Datum narození u kontaktu.

export const OBOR = 'cf000000-0000-4000-8000-000000000001'
export const BIRTH = 'cf000000-0000-4000-8000-000000000002'

type Deps = {
  me: string
  can(permission: string): boolean
  policy<T>(key: string): T
  // Záznam pro odkaz typu record: undefined neexistuje, jinak zda je v rozsahu dat a aktivní a jeho popisek.
  record(entity: CustomFieldEntity, id: string): { inScope: boolean; active: boolean; label: string | null; anonymized?: boolean } | undefined
  userActive(id: string): boolean
}

const READ: Record<CustomFieldEntity, string> = { account: 'crm:accounts:read', contact: 'crm:contacts:read', lead: 'crm:leads:read', deal: 'crm:deals:read' }
const KEY = /^[a-z][a-z0-9_]{0,39}$/
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
const invalid = (errors: FieldText[]) => apiProblem(422, 'validation', undefined, errors)

export function fakeCustomFieldSeed(changedBy: string): CustomField[] {
  const base = { help_text: null, help_text_translations: {}, required: false, default_value: null, status: 'active' as const, max_length: null, scale: null, ref_entity: null, owner_client_id: null, version: 1, created_at: '2026-12-20T09:00:00Z', changed_by: changedBy, changed_at: '2026-12-20T09:00:00Z' }
  return [
    {
      ...base,
      id: OBOR,
      entity: 'account',
      key: 'obor',
      type: 'picklist',
      label: 'Obor',
      label_translations: { en: 'Industry' },
      personal: false,
      position: 10,
      options: [
        { code: 'energetika', label: 'Energetika', label_translations: { en: 'Energy' }, active: true },
        { code: 'strojirenstvi', label: 'Strojírenství', label_translations: { en: 'Engineering' }, active: true },
        { code: 'it', label: 'IT a telekomunikace', label_translations: { en: 'IT and telecoms' }, active: true },
        { code: 'obchod', label: 'Obchod', label_translations: {}, active: false },
      ],
    },
    {
      ...base,
      id: BIRTH,
      entity: 'contact',
      key: 'datum_narozeni',
      type: 'date',
      label: 'Datum narození',
      label_translations: { en: 'Date of birth' },
      help_text: 'Jen se souhlasem kontaktu',
      personal: true,
      position: 10,
      options: [],
    },
  ]
}

// Pole spravované integrací Marketing (ADR-235): skóre kontaktu, uživatel ho jen čte.
export function fakeManagedFieldSeed(changedBy: string, ownerClientId: string): CustomField[] {
  return [
    {
      id: 'cf000000-0000-4000-8000-0000000000a1',
      entity: 'contact',
      key: 'mk_skore',
      type: 'number',
      label: 'Skóre z Marketingu',
      label_translations: { en: 'Marketing score' },
      help_text: null,
      help_text_translations: {},
      required: false,
      default_value: null,
      personal: false,
      status: 'active',
      position: 20,
      options: [],
      max_length: null,
      scale: 0,
      ref_entity: null,
      owner_client_id: ownerClientId,
      version: 1,
      created_at: '2026-12-29T09:00:00Z',
      changed_by: changedBy,
      changed_at: '2026-12-29T09:00:00Z',
    },
  ]
}

export function fakeCustomFields(deps: Deps, seed: CustomField[]) {
  const fields = seed.map((f) => structuredClone(f))
  let nextId = 10
  // Historie změn hodnot (ADR-207): změněná pole při úpravě a sloučení, nejnovější první, s maskováním osobních údajů.
  const history: (CustomFieldHistoryEntry & { entity: CustomFieldEntity; record_id: string })[] = []
  let historyId = 1
  function recordChanges(entity: CustomFieldEntity, recordId: string, before: CustomValues = {}, after: CustomValues = {}, source: 'user' | 'merge' = 'user', at = new Date().toISOString()) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (same(before[key], after[key])) continue
      history.push({ id: historyId++, entity, record_id: recordId, field_key: key, old_value: before[key] ?? null, new_value: after[key] ?? null, value_restricted: false, anonymized: false, source, actor_type: 'user', actor_id: deps.me, changed_at: at })
    }
  }
  // Sloučení vlastních polí jako mergeCustomValues v API (ADR-205): bez volby doplní prázdná pole přeživšího.
  function merge(entity: CustomFieldEntity, survivor: CustomValues = {}, merged: CustomValues = {}, choices: Record<string, 'survivor' | 'merged'> = {}): CustomValues {
    const errors: FieldText[] = []
    for (const key of Object.keys(choices)) {
      if (!fields.some((f) => f.entity === entity && f.key === key)) errors.push({ field: `custom_fields.${key}`, key: 'api.custom_fields.nezname_pole' })
      else if (survivor[key] === undefined && merged[key] === undefined) errors.push({ field: `custom_fields.${key}`, key: 'api.dedupe.pole_nema_hodnotu' })
    }
    if (errors.length) throw invalid(errors)
    const out: CustomValues = { ...survivor }
    for (const key of new Set([...Object.keys(survivor), ...Object.keys(merged)])) {
      if (choices[key] === 'merged') {
        if (merged[key] === undefined) delete out[key]
        else out[key] = merged[key]!
      } else if (!choices[key] && survivor[key] === undefined && merged[key] !== undefined) out[key] = merged[key]!
    }
    return out
  }

  const limits = () => ({ text: deps.policy<number>('custom_text_max_length'), long: deps.policy<number>('custom_long_text_max_length') })
  const textLimit = (f: CustomField) => {
    const policy = f.type === 'long_text' ? limits().long : limits().text
    return f.max_length === null ? policy : Math.min(f.max_length, policy)
  }

  // Ověření jedné nové hodnoty podle typu, jako schéma Ajv z metadat v API.
  function valueErrors(f: CustomField, v: unknown, at: string): FieldText[] {
    const err = (key: string, params?: Record<string, unknown>): FieldText[] => [{ field: at, key, ...(params ? { params } : {}) }]
    switch (f.type) {
      case 'text':
      case 'long_text':
        return typeof v === 'string' && v.length >= 1 && v.length <= textLimit(f) ? [] : err('api.schema.max_length', { limit: textLimit(f) })
      case 'number': {
        const scale = f.scale ?? 0
        const re = scale > 0 ? new RegExp(`^-?\\d{1,18}(\\.\\d{1,${scale}})?$`) : /^-?\d{1,18}$/
        return typeof v === 'string' && re.test(v) ? [] : err('api.schema.pattern', { pattern: re.source })
      }
      case 'money':
        return v && typeof v === 'object' && /^-?\d{1,16}\.\d{2}$/.test((v as { amount: string }).amount) && /^[A-Z]{3}$/.test((v as { currency: string }).currency) ? [] : [{ field: `${at}.amount`, key: 'api.schema.pattern', params: { pattern: '^-?\\d+\\.\\d{2}$' } }]
      case 'date':
        return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? [] : err('api.schema.format', { format: 'date' })
      case 'datetime':
        return typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? [] : err('api.schema.format', { format: 'date-time' })
      case 'boolean':
        return typeof v === 'boolean' ? [] : err('api.schema.type', { type: 'boolean' })
      case 'picklist':
        return typeof v === 'string' && f.options.some((o) => o.code === v) ? [] : err('api.schema.enum', { allowedValues: f.options.map((o) => o.code) })
      case 'multi_picklist':
        return Array.isArray(v) && v.length > 0 && new Set(v).size === v.length && v.every((c) => f.options.some((o) => o.code === c)) ? [] : err('api.schema.enum', { allowedValues: f.options.map((o) => o.code) })
      case 'user':
      case 'record':
        return typeof v === 'string' && /^[0-9a-f-]{36}$/.test(v) ? [] : err('api.schema.format', { format: 'uuid' })
    }
  }

  // Zápis custom jako prepareCustomValues v API: neznámé pole, archivované pole, povinnost, výchozí hodnoty, neaktivní volba,
  // povolená měna, aktivní uživatel a odkaz v rozsahu dat. Hodnota shodná s uloženou se znovu neověřuje.
  function apply(entity: CustomFieldEntity, mode: 'create' | 'update', input: CustomValuesInput | undefined, current: CustomValues = {}, enforceRequired = true): CustomValues {
    const defs = fields.filter((f) => f.entity === entity)
    const errors: FieldText[] = []
    const out: CustomValues = { ...current }
    const given = input ?? {}
    for (const [key, raw] of Object.entries(given)) {
      const f = defs.find((x) => x.key === key)
      const at = `custom.${key}`
      if (!f) {
        errors.push({ field: at, key: 'api.custom_fields.nezname_pole' })
        continue
      }
      const stored = current[key]
      if (raw === null ? stored === undefined : stored !== undefined && same(raw, stored)) continue
      if (f.status === 'archived') {
        errors.push({ field: at, key: 'api.custom_fields.pole_je_archivovane' })
        continue
      }
      // Web je vždy uživatel, pole spravované integrací nezapíše (ADR-235).
      if (f.owner_client_id) {
        errors.push({ field: at, key: 'api.custom_fields.pole_spravuje_integrace' })
        continue
      }
      if (raw === null) {
        if (f.required) errors.push({ field: at, key: 'api.custom_fields.povinne_pole' })
        else delete out[key]
        continue
      }
      const ve = valueErrors(f, raw, at)
      if (ve.length) {
        errors.push(...ve)
        continue
      }
      const value = (f.type === 'datetime' ? new Date(raw as string).toISOString() : raw) as CustomValue
      if (f.type === 'picklist' || f.type === 'multi_picklist') {
        const before = new Set(Array.isArray(stored) ? stored.map(String) : stored !== undefined ? [String(stored)] : [])
        const inactive = (Array.isArray(value) ? value : [value]).map(String).filter((c) => !before.has(c) && f.options.find((o) => o.code === c)?.active === false)
        if (inactive.length) {
          errors.push({ field: at, key: 'api.custom_fields.volba_neni_aktivni', params: { codes: inactive } })
          continue
        }
      }
      if (f.type === 'money') {
        const allowed = deps.policy<string[]>('allowed_currencies')
        const currency = (value as { currency: string }).currency
        if (!allowed.includes(currency)) {
          errors.push({ field: `${at}.currency`, key: 'api.custom_fields.mena_neni_povolena', params: { currency, allowed } })
          continue
        }
      }
      if (f.type === 'user' && !deps.userActive(String(value))) {
        errors.push({ field: at, key: 'api.platform.uzivatel_neni_aktivni' })
        continue
      }
      if (f.type === 'record') {
        const r = deps.can(READ[f.ref_entity!]) ? deps.record(f.ref_entity!, String(value)) : undefined
        if (!r || !r.inScope || !r.active) {
          errors.push({ field: at, key: 'api.custom_fields.zaznam_neexistuje_nebo_neni' })
          continue
        }
      }
      out[key] = value
    }
    if (mode === 'create') {
      for (const f of defs) if (f.status === 'active' && !(f.key in given) && f.default_value !== null) out[f.key] = f.default_value as CustomValue
      if (enforceRequired) for (const f of defs) if (f.status === 'active' && f.required && out[f.key] === undefined && !errors.some((e) => e.field === `custom.${f.key}`)) errors.push({ field: `custom.${f.key}`, key: 'api.custom_fields.povinne_pole' })
    }
    if (errors.length) throw invalid(errors)
    return out
  }

  const requireAdmin = () => {
    if (!deps.can('crm:settings:fields')) throw forbidden('crm:settings:fields')
  }

  function shapeErrors(f: CustomField): FieldText[] {
    const errors: FieldText[] = []
    const pick = f.type === 'picklist' || f.type === 'multi_picklist'
    if (pick && !f.options.length) errors.push({ field: 'options', key: 'api.custom_fields.ciselnik_bez_voleb' })
    if (f.options.length > deps.policy<number>('custom_field_max_options')) errors.push({ field: 'options', key: 'api.custom_fields.prilis_mnoho_voleb', params: { max: deps.policy<number>('custom_field_max_options') } })
    const codes = new Set<string>()
    f.options.forEach((o, i) => {
      if (codes.has(o.code)) errors.push({ field: `options.${i}.code`, key: 'api.custom_fields.kod_volby_se_opakuje' })
      codes.add(o.code)
    })
    if (f.type === 'record' && !f.ref_entity) errors.push({ field: 'ref_entity', key: 'api.custom_fields.odkaz_bez_entity' })
    if (f.default_value !== null && f.default_value !== undefined) {
      if (f.type === 'user' || f.type === 'record') errors.push({ field: 'default_value', key: 'api.custom_fields.vychozi_hodnota_nejde' })
      else errors.push(...valueErrors(f, f.default_value, 'default_value'))
    }
    if (f.owner_client_id && f.required) errors.push({ field: 'required', key: 'api.custom_fields.spravovane_nemuze_byt_povinne' })
    if (f.owner_client_id && f.default_value !== null) errors.push({ field: 'default_value', key: 'api.custom_fields.spravovane_bez_vychozi_hodnoty' })
    return errors
  }

  return {
    fields,
    apply,
    history,
    recordChanges,
    merge,
    get(path: string, query?: Record<string, unknown>): unknown {
      if (path === '/v1/settings/custom-fields') {
        requireAdmin()
        return { items: fields.filter((f) => (!query?.entity || f.entity === query.entity) && (query?.include_archived !== false || f.status === 'active')).map((f) => structuredClone(f)) }
      }
      const one = path.match(/^\/v1\/settings\/custom-fields\/([^/]+)$/)
      if (one) {
        requireAdmin()
        const f = fields.find((x) => x.id === one[1])
        if (!f) throw apiProblem(404, 'not-found')
        return structuredClone(f)
      }
      const schema = path.match(/^\/v1\/custom-fields\/schemas\/([a-z]+)$/)
      if (schema) {
        const entity = schema[1] as CustomFieldEntity
        if (!deps.can(READ[entity])) throw forbidden(READ[entity])
        return {
          entity,
          fields: fields.filter((f) => f.entity === entity).sort((a, b) => a.position - b.position).map((f) => ({ ...structuredClone(f), writable: !f.owner_client_id })),
          values_schema: { type: 'object' },
          limits: { values_max_bytes: deps.policy<number>('custom_values_max_bytes'), text_max_length: limits().text, long_text_max_length: limits().long },
        }
      }
      const hist = path.match(/^\/v1\/custom-fields\/history\/([a-z]+)\/([^/]+)$/)
      if (hist) {
        const entity = hist[1] as CustomFieldEntity
        if (!deps.can('crm:custom_fields:history')) throw forbidden('crm:custom_fields:history')
        if (!deps.can(READ[entity])) throw forbidden(READ[entity])
        const r = deps.record(entity, hist[2]!)
        if (!r || !r.inScope) throw apiProblem(404, 'not-found')
        const personal = new Set(fields.filter((f) => f.entity === entity && f.personal).map((f) => f.key))
        const seePersonal = deps.can('crm:custom_fields:history_personal')
        const all = history.filter((h) => h.entity === entity && h.record_id === hist[2]).sort((a, b) => b.id - a.id)
        const start = query?.cursor ? all.findIndex((h) => String(h.id) === query.cursor) + 1 : 0
        const limit = Number(query?.limit ?? 50)
        const slice = all.slice(start, start + limit)
        return {
          items: slice.map(({ entity: _e, record_id: _r, ...h }) => {
            const restricted = personal.has(h.field_key) && !seePersonal && !h.anonymized
            return { ...structuredClone(h), value_restricted: restricted, old_value: restricted ? null : h.old_value, new_value: restricted ? null : h.new_value }
          }),
          next_cursor: start + limit < all.length ? String(slice.at(-1)!.id) : null,
        }
      }
      if (path === '/v1/custom-fields/ref-labels') {
        const kind = String(query?.kind) as CustomFieldEntity
        return {
          items: String(query?.ids)
            .split(',')
            .map((id) => {
              const r = deps.can(READ[kind]) ? deps.record(kind, id) : undefined
              if (!r || !r.inScope) return { id, label: null, restricted: true }
              return { id, label: r.label, ...(r.anonymized ? { anonymized: true } : {}) }
            }),
        }
      }
      return undefined
    },
    post(path: string, body: unknown): unknown {
      if (path !== '/v1/settings/custom-fields') return undefined
      requireAdmin()
      const b = body as CustomFieldCreate
      if (!KEY.test(b.key)) throw invalid([{ field: 'key', key: 'api.schema.pattern', params: { pattern: KEY.source } }])
      if (fields.some((f) => f.entity === b.entity && f.key === b.key)) throw apiProblem(409, 'conflict', { key: 'api.custom_fields.klic_uz_existuje' })
      const max = deps.policy<number>('custom_fields_max_per_entity')
      const f: CustomField = {
        id: `cf000000-0000-4000-8000-0000000000${String(nextId++)}`,
        entity: b.entity,
        key: b.key,
        type: b.type,
        label: b.label,
        label_translations: b.label_translations ?? {},
        help_text: b.help_text ?? null,
        help_text_translations: b.help_text_translations ?? {},
        required: b.required ?? false,
        default_value: b.default_value ?? null,
        personal: b.personal ?? false,
        status: 'active',
        position: b.position ?? 0,
        options: (b.options ?? []).map((o) => ({ ...o, label_translations: o.label_translations ?? {}, active: o.active !== false })),
        max_length: b.max_length ?? null,
        scale: b.type === 'number' ? (b.scale ?? 0) : null,
        ref_entity: b.ref_entity ?? null,
        owner_client_id: b.owner_client_id ?? null,
        version: 1,
        created_at: '2026-12-26T10:00:00Z',
        changed_by: deps.me,
        changed_at: '2026-12-26T10:00:00Z',
      }
      const errors = shapeErrors(f)
      if (fields.filter((x) => x.entity === b.entity && x.status === 'active').length >= max) errors.push({ field: 'entity', key: 'api.custom_fields.prilis_mnoho_poli', params: { max } })
      if (errors.length) throw invalid(errors)
      fields.push(f)
      return structuredClone(f)
    },
    patch(path: string, body: unknown, ifMatch: number): unknown {
      const m = path.match(/^\/v1\/settings\/custom-fields\/([^/]+)$/)
      if (!m) return undefined
      requireAdmin()
      const f = fields.find((x) => x.id === m[1])
      if (!f) throw apiProblem(404, 'not-found')
      if (ifMatch !== f.version) throw apiProblem(412, 'precondition-failed')
      const b = body as CustomFieldUpdate
      const errors: FieldText[] = []
      if (b.type !== undefined && b.type !== f.type && !(f.type === 'text' && b.type === 'long_text')) errors.push({ field: 'type', key: 'api.custom_fields.zmena_typu_nejde', params: { from: f.type, to: b.type } })
      if (b.personal === false && f.personal) errors.push({ field: 'personal', key: 'api.custom_fields.osobni_udaj_nejde_vypnout' })
      if (b.options) {
        const missing = f.options.filter((o) => !b.options!.some((n) => n.code === o.code)).map((o) => o.code)
        if (missing.length) errors.push({ field: 'options', key: 'api.custom_fields.volbu_nejde_odebrat', params: { codes: missing } })
      }
      const next: CustomField = { ...f, ...(b as Partial<CustomField>), options: b.options ? b.options.map((o) => ({ ...o, label_translations: o.label_translations ?? {}, active: o.active !== false })) : f.options }
      if (next.status === 'archived') next.required = false
      errors.push(...shapeErrors(next))
      if (f.status === 'archived' && next.status === 'active' && fields.filter((x) => x.entity === f.entity && x.status === 'active').length >= deps.policy<number>('custom_fields_max_per_entity')) {
        errors.push({ field: 'status', key: 'api.custom_fields.prilis_mnoho_poli', params: { max: deps.policy<number>('custom_fields_max_per_entity') } })
      }
      if (errors.length) throw invalid(errors)
      Object.assign(f, next, { version: f.version + 1, changed_by: deps.me, changed_at: '2026-12-26T11:00:00Z' })
      return structuredClone(f)
    },
  }
}
