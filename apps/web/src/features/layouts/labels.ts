import type { CustomFieldEntity, RecordField } from '../../api/types'
import { useI18n } from '../../i18n/I18n'
import { useCustomFieldSchema } from '../customFields/hooks'
import { fieldLabel, optionLabel } from '../customFields/model'

// Popisky polí záznamu pro editory pravidel a rozložení: standardní pole z katalogu textů record_fields.<entita>.<klíč>,
// vlastní pole z metadat s překlady (ADR-96, ADR-199). Hodnoty výčtů standardních polí z record_fields.value.
export function useFieldLabels(entity: CustomFieldEntity) {
  const i18n = useI18n()
  const schema = useCustomFieldSchema(entity)
  const custom = new Map((schema.data?.fields ?? []).map((f) => [`custom.${f.key}`, f]))
  return {
    label(key: string): string {
      const f = custom.get(key)
      if (f) return fieldLabel(f, i18n.locale)
      return key.startsWith('custom.') ? key.slice('custom.'.length) : i18n.t(`record_fields.${entity}.${key}`)
    },
    valueLabel(field: RecordField | undefined, value: string): string {
      const f = field ? custom.get(field.key) : undefined
      if (f) {
        const o = f.options.find((x) => x.code === value)
        return o ? optionLabel(o, i18n.locale) : value
      }
      return i18n.t('record_fields.value', { value })
    },
  }
}
