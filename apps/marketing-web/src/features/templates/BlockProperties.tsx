import { useState } from 'react'
import { Checkbox } from 'react-aria-components'
import { TEXT_ATTRIBUTE_TYPES, VARIABLE_NAMES, type Block, type ContentBlock, type TemplateContent } from '@crm/email-templates'
import type { Condition } from '@crm/conditions'
import type { Schemas } from '../../api/client'
import { Btn, Field } from '../../components/ui'
import { useI18n } from '../../i18n/I18n'
import { ConditionEditor } from '../conditions/ConditionEditor'
import { fromCondition, newGroup, toCondition, type EditorField, type Group } from '../conditions/conditionModel'
import { addToColumn, ADDABLE, createBlock, type BlockType } from './editorModel'
import { MarkupField, SelectField } from './fields'
import { parsePlain, parseRich, serializeInline, serializeRich } from './markup'

type Props = {
  content: TemplateContent
  block: Block
  locale: string
  errors: string[]
  attributes: Schemas['TemplateAttribute'][]
  readOnly: boolean
  onChange(next: Block): void
  onContent(next: TemplateContent): void
  onSelect(id: string): void
}

// Vlastnosti vybraného bloku. Texty se upravují v jazyce úprav, ostatní vlastnosti platí pro všechny jazyky.
const CONDITION_TYPE = { string: 'string', number: 'number', boolean: 'boolean', date: 'date', datetime: 'datetime', string_list: 'multi_enum' } as const

// Pole podmínky zobrazení bloku: atributy s účelem personalizace pod klíčem attr.<klíč> (ADR-283).
export function conditionFieldsOf(attrs: Schemas['TemplateAttribute'][]): EditorField[] {
  return attrs.map((a) => ({ key: `attr.${a.key}`, type: CONDITION_TYPE[a.type], group: 'attribute', label: a.label, personal: a.personal }))
}

// Podmínka zobrazení bloku. Editor drží rozepsanou podmínku a do bloku zapíše převedený strom, kontrola ji ohlásí
// u bloku stejně jako API.
function Visibility({ block, attributes, readOnly, onChange }: { block: Exclude<Block, { type: 'footer' }>; attributes: Schemas['TemplateAttribute'][]; readOnly: boolean; onChange(next: Block): void }) {
  const i18n = useI18n()
  const { t } = i18n
  const fields = conditionFieldsOf(attributes)
  const fmt = { zonedInput: (v: string) => i18n.zonedInput(v), decimalInput: (v: string | number) => i18n.decimalInput(v) }
  const [group, setGroup] = useState<Group | null>(() => (block.visible_if ? fromCondition(block.visible_if as Condition, fields, fmt) : null))
  const ctx = { parseDecimal: (v: string) => i18n.parseDecimal(v, { negative: true }), instant: (v: string) => i18n.instant(v) }
  const set = (g: Group | null) => {
    setGroup(g)
    const next = { ...block } as Block & { visible_if?: Condition }
    if (g) next.visible_if = toCondition(g, fields, ctx)
    else delete next.visible_if
    onChange(next)
  }
  return (
    <div className="visibility">
      <Checkbox isSelected={!!block.visible_if} isDisabled={readOnly || (!attributes.length && !block.visible_if)} onChange={(on) => set(on ? (group ?? newGroup()) : null)}>
        {t('web.templates.visible_if')}
      </Checkbox>
      <p className="hint">{attributes.length ? t('web.templates.visible_if_hint') : t('web.templates.visible_if_no_attributes')}</p>
      {block.visible_if ? group ? <ConditionEditor legend={t('web.templates.visible_if_condition')} value={group} fields={fields} errors={new Map()} readOnly={readOnly} onChange={set} /> : <p className="alert">{t('web.segments.unsupported')}</p> : null}
    </div>
  )
}

export function BlockProperties({ content, block, locale, errors, attributes, readOnly, onChange, onContent, onSelect }: Props) {
  const { t } = useI18n()
  const align = (value: string, set: (v: 'left' | 'center' | 'right') => void) => (
    <SelectField label={t('web.templates.align')} value={value} isDisabled={readOnly} options={(['left', 'center', 'right'] as const).map((v) => ({ value: v, label: t(`web.templates.align_${v}`) }))} onChange={(v) => set(v as 'left' | 'center' | 'right')} />
  )
  const color = (label: string, value: string, set: (v: string) => void) => <Field label={label} name={label} value={value} onChange={set} isReadOnly={readOnly} description={t('web.templates.color_hint')} />
  const key = `${block.id}-${locale}`
  const variables = [...VARIABLE_NAMES, ...attributes.filter((a) => TEXT_ATTRIBUTE_TYPES.includes(a.type)).map((a) => `attr.${a.key}`)]
  const markupHint = t('web.templates.markup_hint', { variables: variables.map((v) => `{{${v}}}`).join(', ') })

  const box =
    block.type === 'spacer' ? null : (
      <>
        <Field label={t('web.templates.background')} name="background" value={block.background ?? ''} isReadOnly={readOnly} description={t('web.templates.background_hint')} onChange={(v) => onChange({ ...block, ...(v ? { background: v } : { background: undefined }) } as Block)} />
        <SelectField
          label={t('web.templates.padding')}
          value={block.padding ?? (block.type === 'footer' ? 'large' : 'medium')}
          isDisabled={readOnly}
          options={(['none', 'small', 'medium', 'large'] as const).map((v) => ({ value: v, label: t(`web.templates.padding_${v}`) }))}
          onChange={(v) => onChange({ ...block, padding: v } as Block)}
        />
      </>
    )

  let body = null
  switch (block.type) {
    case 'heading':
      body = (
        <>
          <MarkupField key={key} label={t('web.templates.heading_text')} initial={serializeInline(block.text[locale] ?? [])} rows={2} parse={(s) => parsePlain(s, true)} onChange={(v) => onChange({ ...block, text: { ...block.text, [locale]: v } })} description={markupHint} errors={errors} isReadOnly={readOnly} />
          <SelectField label={t('web.templates.level')} value={block.level} isDisabled={readOnly} options={([1, 2, 3] as const).map((v) => ({ value: v, label: t('web.templates.level_n', { level: v }) }))} onChange={(v) => onChange({ ...block, level: v })} />
          {align(block.align, (v) => onChange({ ...block, align: v }))}
        </>
      )
      break
    case 'text':
      body = (
        <>
          <MarkupField key={key} label={t('web.templates.text')} initial={serializeRich(block.content[locale])} rows={8} parse={parseRich} onChange={(v) => onChange({ ...block, content: { ...block.content, [locale]: v } })} description={markupHint} errors={errors} isReadOnly={readOnly} />
          {align(block.align, (v) => onChange({ ...block, align: v }))}
        </>
      )
      break
    case 'image':
      body = (
        <>
          <Field label={t('web.templates.image_src')} name="src" value={block.src} inputMode="url" isReadOnly={readOnly} description={t('web.templates.image_src_hint')} onChange={(v) => onChange({ ...block, src: v })} />
          <Field key={key} label={t('web.templates.image_alt')} name="alt" value={block.alt[locale] ?? ''} isReadOnly={readOnly} description={t('web.templates.image_alt_hint')} onChange={(v) => onChange({ ...block, alt: { ...block.alt, [locale]: v } })} />
          <Field label={t('web.templates.image_width')} name="width" value={String(block.width)} inputMode="numeric" isReadOnly={readOnly} description={t('web.templates.image_width_hint')} onChange={(v) => onChange({ ...block, width: /^\d+$/.test(v) ? Number(v) : 0 })} />
          <Field label={t('web.templates.image_href')} name="href" value={block.href ?? ''} inputMode="url" isReadOnly={readOnly} onChange={(v) => onChange({ ...block, ...(v ? { href: v } : { href: undefined }) } as Block)} />
          {align(block.align, (v) => onChange({ ...block, align: v }))}
        </>
      )
      break
    case 'button':
      body = (
        <>
          <Field key={`${key}-l`} label={t('web.templates.button_label')} name="label" value={block.label[locale] ?? ''} isReadOnly={readOnly} onChange={(v) => onChange({ ...block, label: { ...block.label, [locale]: v } })} />
          <Field key={`${key}-h`} label={t('web.templates.button_href')} name="href" value={block.href[locale] ?? ''} inputMode="url" isReadOnly={readOnly} description={t('web.templates.href_hint')} onChange={(v) => onChange({ ...block, href: { ...block.href, [locale]: v } })} />
          {align(block.align, (v) => onChange({ ...block, align: v }))}
          {color(t('web.templates.button_color'), block.color, (v) => onChange({ ...block, color: v }))}
          {color(t('web.templates.button_text_color'), block.text_color, (v) => onChange({ ...block, text_color: v }))}
        </>
      )
      break
    case 'divider':
      body = color(t('web.templates.divider_color'), block.color, (v) => onChange({ ...block, color: v }))
      break
    case 'spacer':
      body = <SelectField label={t('web.templates.spacer_size')} value={block.size} isDisabled={readOnly} options={(['small', 'medium', 'large'] as const).map((v) => ({ value: v, label: t(`web.templates.padding_${v}`) }))} onChange={(v) => onChange({ ...block, size: v })} />
      break
    case 'footer':
      body = (
        <>
          <p className="hint">{t('web.templates.footer_hint')}</p>
          <MarkupField key={key} label={t('web.templates.footer_note')} initial={serializeRich(block.note?.[locale])} rows={3} parse={parseRich} description={markupHint} errors={errors} isReadOnly={readOnly} onChange={(v) => onChange(v.length || Object.entries(block.note ?? {}).some(([l, x]) => l !== locale && x.length) ? { ...block, note: { ...Object.fromEntries(content.locales.map((l) => [l, block.note?.[l] ?? []])), [locale]: v } } : { ...block, note: undefined })} />
        </>
      )
      break
    case 'columns':
      body = (
        <>
          <SelectField
            label={t('web.templates.column_count')}
            value={block.columns.length}
            isDisabled={readOnly}
            options={[2, 3].map((v) => ({ value: v, label: String(v) }))}
            onChange={(n) => {
              if (n === block.columns.length) return
              if (n > block.columns.length) onChange({ ...block, columns: [...block.columns, { id: `${block.id}c${block.columns.length}`, blocks: [] }] })
              else onChange({ ...block, columns: block.columns.slice(0, n) })
            }}
          />
          {block.columns.map((col, i) => (
            <fieldset key={col.id} className="column-edit">
              <legend>{t('web.templates.column_n', { n: i + 1 })}</legend>
              {col.blocks.length ? (
                <ul className="plain-list">
                  {col.blocks.map((inner) => (
                    <li key={inner.id}>
                      <Btn variant="secondary" onPress={() => onSelect(inner.id)}>
                        {t('web.templates.edit_block', { type: t(`web.templates.block_${inner.type}`) })}
                      </Btn>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="hint">{t('web.templates.column_empty')}</p>
              )}
              {!readOnly ? (
                <SelectField<BlockType | ''>
                  label={t('web.templates.column_add')}
                  value=""
                  options={[{ value: '', label: t('web.templates.choose_block') }, ...ADDABLE.filter((x) => x !== 'columns').map((x) => ({ value: x, label: t(`web.templates.block_${x}`) }))]}
                  onChange={(type) => {
                    if (!type) return
                    const nb = createBlock(type, content, t) as ContentBlock
                    onContent(addToColumn(content, block.id, i, nb))
                    onSelect(nb.id)
                  }}
                />
              ) : null}
            </fieldset>
          ))}
        </>
      )
      break
  }
  return (
    <section className="panel properties" aria-labelledby="properties-title">
      <h2 id="properties-title">{t('web.templates.properties', { type: t(`web.templates.block_${block.type}`) })}</h2>
      {errors.length && block.type !== 'text' && block.type !== 'heading' && block.type !== 'footer' ? (
        <ul className="field-error block-errors">
          {errors.map((e, i) => (
            <li key={i}>{e}</li>
          ))}
        </ul>
      ) : null}
      {body}
      {box}
      {block.type !== 'footer' ? <Visibility key={block.id} block={block} attributes={attributes} readOnly={readOnly} onChange={onChange} /> : null}
    </section>
  )
}
