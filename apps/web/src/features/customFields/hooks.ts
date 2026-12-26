import { useQuery } from '@tanstack/react-query'
import { useApi } from '../../api/ApiContext'
import type { CustomFieldEntity, CustomFieldSchema, ReportRefLabels } from '../../api/types'

// Aktuální schéma vlastních polí entity (ADR-196). Formulář i detail se podle něj skládají, změna metadat se projeví
// po vypršení krátké cache nebo po uložení pole v nastavení, které klíč zneplatní.
export function useCustomFieldSchema(entity: CustomFieldEntity) {
  const api = useApi()
  return useQuery({ queryKey: ['custom-fields', 'schema', entity], queryFn: () => api.get<CustomFieldSchema>(`/v1/custom-fields/schemas/${entity}`), staleTime: 60_000 })
}

// Popisky záznamů, na které odkazují vlastní pole typu record, jen v rozsahu dat uživatele (ADR-198).
export function useCustomRefLabels(kind: CustomFieldEntity | null, ids: string[]) {
  const api = useApi()
  const wanted = [...new Set(ids)].sort()
  const q = useQuery({
    queryKey: ['custom-fields', 'ref-labels', kind, wanted.join(',')],
    enabled: !!kind && wanted.length > 0,
    queryFn: () => api.get<ReportRefLabels>('/v1/custom-fields/ref-labels', { kind: kind!, ids: wanted.join(',') }),
    staleTime: 60_000,
  })
  return new Map((q.data?.items ?? []).map((v) => [v.id, v]))
}
