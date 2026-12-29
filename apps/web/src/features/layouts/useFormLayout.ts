import { useMemo } from 'react'
import type { CustomField, CustomFieldEntity } from '../../api/types'
import { useI18n } from '../../i18n/I18n'
import { layoutFields } from '../customFields/model'
import { useEffectiveLayout, useRecordFields } from './hooks'
import { layoutRequiredCustom, placeFields } from './model'

// Rozložení formuláře entity pro přihlášeného: sekce s poli, která formulář umí zadat, vlastní pole mimo rozložení pro sekci
// Další údaje a klíče vlastních polí povinných podle rozložení (ADR-202).
export function useFormLayout(entity: CustomFieldEntity, known: readonly string[], custom: readonly CustomField[]) {
  const { locale } = useI18n()
  const layout = useEffectiveLayout(entity)
  const fields = useRecordFields(entity)
  const alwaysShown = useMemo(() => (fields.data?.fields ?? []).filter((f) => f.create_required).map((f) => f.key), [fields.data])
  const active = layoutFields([...custom])
  const placed = placeFields(layout.data, known, active, locale, alwaysShown)
  return { ...placed, builtin: !layout.data || layout.data.source === 'builtin', requiredCustom: layoutRequiredCustom(placed.sections) }
}

export type FormLayout = ReturnType<typeof useFormLayout>
