import type { PageLayout, PageLayoutCreate, PageLayoutUpdate, RecordField } from '../../api/types'

// Editor rozložení stránky (ADR-202). Pravidla odpovídají API se stejnými cestami chyb (sections.<i>.fields.<j>.field).

export const ROLES = ['admin', 'manager', 'sales', 'service', 'readonly', 'bi', 'legal'] as const

export type ItemDraft = { field: string; required: boolean }
export type SectionDraft = { id: string; key: string; label: string; label_translations: Record<string, string>; columns: 1 | 2; fields: ItemDraft[] }
export type LayoutDraft = { name: string; is_default: boolean; roles: string[]; priority: string; sections: SectionDraft[] }
export type DraftError = { field: string; key: string; params?: Record<string, string | number | string[]> }

let seq = 0
const sid = () => `s${++seq}`

export function newSection(index: number, label = ''): SectionDraft {
  return { id: sid(), key: `sekce_${index}`, label, label_translations: {}, columns: 2, fields: [] }
}

// Nové rozložení začíná jednou sekcí s poli, která API při založení vyžaduje, protože bez nich by rozložení neprošlo.
export function newLayoutDraft(fields: readonly RecordField[], label: string): LayoutDraft {
  const section = newSection(1, label)
  section.key = 'hlavni'
  section.fields = fields.filter((f) => f.create_required).map((f) => ({ field: f.key, required: false }))
  return { name: '', is_default: false, roles: [], priority: '0', sections: [section] }
}

export function draftOfLayout(l: PageLayout): LayoutDraft {
  return {
    name: l.name,
    is_default: l.is_default,
    roles: [...l.roles],
    priority: String(l.priority),
    sections: l.sections.map((s) => ({ id: sid(), key: s.key, label: s.label, label_translations: { ...(s.label_translations ?? {}) }, columns: s.columns === 2 ? 2 : 1, fields: s.fields.map((f) => ({ field: f.field, required: f.required === true })) })),
  }
}

export const placedFields = (d: LayoutDraft) => new Set(d.sections.flatMap((s) => s.fields.map((f) => f.field)))

export function layoutDraftErrors(d: LayoutDraft, fields: readonly RecordField[]): DraftError[] {
  const errors: DraftError[] = []
  const byKey = new Map(fields.map((f) => [f.key, f]))
  if (!d.name.trim()) errors.push({ field: 'name', key: 'page_layouts.name_required' })
  if (!/^\d{1,4}$/.test(d.priority.trim()) || Number(d.priority) > 1000) errors.push({ field: 'priority', key: 'page_layouts.priority_invalid' })
  const keys = new Set<string>()
  d.sections.forEach((s, si) => {
    if (!s.label.trim()) errors.push({ field: `sections.${si}.label`, key: 'page_layouts.section_label_required' })
    if (keys.has(s.key)) errors.push({ field: `sections.${si}.key`, key: 'api.page_layouts.sekce_se_opakuje' })
    keys.add(s.key)
    if (!s.fields.length) errors.push({ field: `sections.${si}.fields`, key: 'page_layouts.section_empty' })
    s.fields.forEach((it, fi) => {
      const f = byKey.get(it.field)
      if (it.required && f?.source === 'standard' && f.form === 'none') errors.push({ field: `sections.${si}.fields.${fi}.required`, key: 'api.page_layouts.povinne_jen_ve_formulari' })
    })
  })
  const placed = placedFields(d)
  const missing = fields.filter((f) => f.create_required && !placed.has(f.key)).map((f) => f.key)
  if (missing.length) errors.push({ field: 'sections', key: 'api.page_layouts.chybi_povinna_pole', params: { fields: missing } })
  return errors
}

const sectionsOf = (d: LayoutDraft) =>
  d.sections.map((s) => ({
    key: s.key,
    label: s.label.trim(),
    label_translations: Object.fromEntries(Object.entries(s.label_translations).filter(([, v]) => v.trim())),
    columns: s.columns,
    fields: s.fields.map((f) => (f.required ? { field: f.field, required: true } : { field: f.field })),
  }))

export function toCreate(entity: PageLayoutCreate['entity'], d: LayoutDraft): PageLayoutCreate {
  return { entity, name: d.name.trim(), is_default: d.is_default, roles: [...d.roles].sort() as PageLayoutCreate['roles'], priority: Number(d.priority), sections: sectionsOf(d) }
}

export function toUpdate(l: PageLayout, d: LayoutDraft): PageLayoutUpdate {
  const next = toCreate(l.entity, d)
  const out: PageLayoutUpdate = {}
  if (next.name !== l.name) out.name = next.name
  if (next.is_default !== l.is_default) out.is_default = next.is_default!
  if (JSON.stringify(next.roles) !== JSON.stringify([...l.roles].sort())) out.roles = next.roles!
  if (next.priority !== l.priority) out.priority = next.priority!
  if (JSON.stringify(next.sections) !== JSON.stringify(l.sections)) out.sections = next.sections
  return out
}

// Přesun pole v rámci sekce nebo do jiné sekce. Klávesnicí i přetažením se volá stejná funkce.
export function moveField(d: LayoutDraft, from: { section: number; index: number }, to: { section: number; index: number }): LayoutDraft {
  const sections = d.sections.map((s) => ({ ...s, fields: [...s.fields] }))
  const [item] = sections[from.section]!.fields.splice(from.index, 1)
  if (!item) return d
  const target = sections[to.section]!
  target.fields.splice(Math.max(0, Math.min(to.index, target.fields.length)), 0, item)
  return { ...d, sections }
}

export function moveSection(d: LayoutDraft, from: number, to: number): LayoutDraft {
  if (to < 0 || to >= d.sections.length) return d
  const sections = [...d.sections]
  const [s] = sections.splice(from, 1)
  sections.splice(to, 0, s!)
  return { ...d, sections }
}
