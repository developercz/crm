import { useState } from 'react'
import type { CustomFieldEntity, CustomValues, CustomValuesInput } from '../../api/types'
import { useI18n } from '../../i18n/I18n'
import { collectCustom, type Limits } from './model'
import { useCustomFieldSchema } from './hooks'

const NO_LIMITS: Limits = { text_max_length: 255, long_text_max_length: 10000 }

// Vlastní pole ve formuláři záznamu: schéma, chyby z kontroly v prohlížeči a čtení hodnot při odeslání (ADR-196, ADR-199).
// collect vrací null, pokud kontrola našla chybu, a chyby pak ukáže formulář u polí custom.<klíč>.
export function useCustomForm(entity: CustomFieldEntity, current?: CustomValues) {
  const i18n = useI18n()
  const schema = useCustomFieldSchema(entity)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const fields = schema.data?.fields ?? []
  const limits = schema.data?.limits ?? NO_LIMITS
  return {
    fields,
    limits,
    errors,
    clear: () => setErrors({}),
    // layoutRequired jsou klíče polí povinných podle rozložení stránky, povinnost platí jen v UI (ADR-202).
    collect(data: FormData, layoutRequired?: ReadonlySet<string>): { custom: CustomValuesInput | undefined } | null {
      const r = collectCustom(fields, data, i18n, limits, current, layoutRequired)
      setErrors(r.errors)
      return Object.keys(r.errors).length ? null : { custom: r.custom }
    },
  }
}
