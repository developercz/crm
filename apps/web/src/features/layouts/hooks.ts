import { useQuery } from '@tanstack/react-query'
import { useApi } from '../../api/ApiContext'
import type { CustomFieldEntity, EffectivePageLayout, RecordFieldList, ValidationRuleSet } from '../../api/types'

// Rozložení přihlášeného uživatele podle jeho rolí (ADR-202). Změna rozložení v nastavení klíč zneplatní.
export function useEffectiveLayout(entity: CustomFieldEntity) {
  const api = useApi()
  return useQuery({ queryKey: ['page-layouts', 'effective', entity], queryFn: () => api.get<EffectivePageLayout>(`/v1/page-layouts/${entity}`), staleTime: 60_000 })
}

// Pole entity pro editory pravidel a rozložení: standardní z kontraktu a vlastní pole s typem jazyka podmínek (ADR-200).
export function useRecordFields(entity: CustomFieldEntity) {
  const api = useApi()
  return useQuery({ queryKey: ['record-fields', entity], queryFn: () => api.get<RecordFieldList>(`/v1/record-fields/${entity}`), staleTime: 60_000 })
}

// Aktivní validační pravidla entity pro okamžitou zpětnou vazbu ve formuláři (ADR-200). Rozhoduje vyhodnocení v API.
export function useRuleSet(entity: CustomFieldEntity) {
  const api = useApi()
  return useQuery({ queryKey: ['validation-rules', 'set', entity], queryFn: () => api.get<ValidationRuleSet>(`/v1/validation-rules/${entity}`), staleTime: 60_000 })
}
