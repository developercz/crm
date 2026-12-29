import type { CustomField, CustomFieldEntity, CustomValues, ReportRefValue } from '../../api/types'
import { useUsers } from '../../api/hooks'
import { useI18n, type I18n } from '../../i18n/I18n'
import { detailFields, displayValue, fieldLabel } from './model'
import { useCustomFieldSchema, useCustomRefLabels } from './hooks'
import styles from './CustomFields.module.css'
import record from '../../components/record.module.css'

// Text odkazovaného záznamu: popisek, přeložená značka po výmazu, nebo nedostupný záznam mimo rozsah dat (ADR-192, ADR-198).
export function refLabelText(i18n: I18n, v: ReportRefValue | undefined): string {
  if (!v) return ''
  if (v.anonymized) return i18n.t('common.anonymized')
  if (v.restricted || v.label === null || v.label === undefined) return i18n.t('custom_fields.record_unavailable')
  return v.label
}

// Sekce Další údaje na konci podrobností záznamu (P2). Archivované pole se ukáže, jen když záznam nese hodnotu.
// Pole, která rozložení stránky umístilo do svých sekcí, předá stránka v placed a sekce je vynechá (ADR-202).
export function CustomFieldsSection({ entity, values, placed }: { entity: CustomFieldEntity; values: CustomValues | undefined; placed?: ReadonlySet<string> }) {
  const i18n = useI18n()
  const schema = useCustomFieldSchema(entity)
  const fields = detailFields(schema.data?.fields ?? [], values).filter((f) => !placed?.has(f.key))
  if (!fields.length) return null
  return (
    <section className={styles.section} aria-labelledby={`custom-${entity}`}>
      <h2 id={`custom-${entity}`}>{i18n.t('custom_fields.section')}</h2>
      <dl className={record.fields}>
        {fields.map((f) => (
          <CustomValueRow key={f.id} field={f} values={values} />
        ))}
      </dl>
    </section>
  )
}

export function CustomValueRow({ field: f, values }: { field: CustomField; values: CustomValues | undefined }) {
  const i18n = useI18n()
  const { nameOf } = useUsers(f.type === 'user')
  const value = values?.[f.key]
  const refs = useCustomRefLabels(f.type === 'record' ? f.ref_entity : null, f.type === 'record' && typeof value === 'string' ? [value] : [])
  const text =
    value === undefined
      ? '—'
      : f.type === 'user'
        ? nameOf(String(value)) || i18n.t('custom_fields.record_unavailable')
        : f.type === 'record'
          ? refLabelText(i18n, refs.get(String(value))) || '…'
          : displayValue(f, value, i18n)
  return (
    <>
      <dt className={f.status === 'archived' ? styles.archived : undefined}>
        {fieldLabel(f, i18n.locale)}
        {f.status === 'archived' ? ` (${i18n.t('custom_fields.archived')})` : ''}
        {f.owner_client_id ? ` (${i18n.t('custom_fields.managed_short')})` : ''}
      </dt>
      <dd>{text}</dd>
    </>
  )
}
