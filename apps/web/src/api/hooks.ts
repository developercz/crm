import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { useApi } from './ApiContext'
import type { Query } from './client'
import type { LegalEntity, Page, Pipeline, Policies, ReasonCode, User } from './types'

// Kurzorové stránkování podle API, další stránka na vyžádání (UX 5).
export function usePaged<T>(key: unknown[], path: string, query: Query = {}, enabled = true) {
  const api = useApi()
  const q = useInfiniteQuery({
    queryKey: [...key, query],
    enabled,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => api.get<Page<T>>(path, { limit: 50, ...query, cursor: pageParam }),
    getNextPageParam: (last) => last.next_cursor ?? null,
    // Při změně řazení nebo filtru zůstane do načtení předchozí výsledek. Tabulka tak nezmizí a fokus v ní
    // zůstane na místě, například na záhlaví sloupce, podle kterého uživatel právě řadí (WCAG 2.4.3).
    placeholderData: keepPreviousData,
  })
  return { ...q, items: q.data?.pages.flatMap((p) => p.items) ?? [] }
}

// Uživatelé pro zobrazení vlastníka a výběr nového (ADR-90).
// enabled false seznam nenačte, například když čtenář nemá crm:users:read nebo jména nepotřebuje.
export function useUsers(enabled = true) {
  const api = useApi()
  const q = useQuery({ queryKey: ['users'], enabled, queryFn: () => api.get<{ items: User[] }>('/v1/users'), staleTime: 300_000 })
  const byId = new Map((q.data?.items ?? []).map((u) => [u.id, u]))
  return { ...q, users: q.data?.items ?? [], nameOf: (id: string | null | undefined) => (id ? (byId.get(id)?.display_name ?? '') : '') }
}

// Pipeline s fázemi. Mění se zřídka, proto delší cache (ADR-54).
export function usePipelines(enabled = true) {
  const api = useApi()
  const q = useQuery({ queryKey: ['pipelines'], enabled, queryFn: () => api.get<{ items: Pipeline[] }>('/v1/pipelines'), staleTime: 300_000 })
  const pipelines = q.data?.items ?? []
  const stageOf = (id: string | null | undefined) => pipelines.flatMap((p) => p.stages).find((s) => s.id === id)
  return { ...q, pipelines, stageOf }
}

// Aktivní položky číselníku důvodů (ADR-47).
export function useReasonCodes(list: ReasonCode['list'], enabled = true) {
  const api = useApi()
  const q = useQuery({ queryKey: ['reason-codes', list], enabled, queryFn: () => api.get<{ items: ReasonCode[] }>('/v1/settings/reason-codes', { list }), staleTime: 300_000 })
  return { ...q, codes: [...(q.data?.items ?? [])].sort((a, b) => a.order - b.order) }
}

// Politiky řídí, které akce UI nabízí. Platí aktuální hodnota (ADR-62).
export function usePolicies() {
  const api = useApi()
  return useQuery({ queryKey: ['policies'], queryFn: () => api.get<Policies>('/v1/settings/policies'), staleTime: 60_000 })
}

// Právní subjekty jen ke čtení pro každého přihlášeného (ADR-176). Mění se zřídka.
export function useLegalEntities() {
  const api = useApi()
  return useQuery({ queryKey: ['legal-entities'], queryFn: () => api.get<{ items: LegalEntity[] }>('/v1/legal-entities'), staleTime: 300_000 })
}
