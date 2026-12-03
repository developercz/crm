import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { useApi } from './ApiContext'
import type { Query } from './client'
import type { Page, User } from './types'

// Kurzorové stránkování podle API, další stránka na vyžádání (UX 5).
export function usePaged<T>(key: unknown[], path: string, query: Query = {}, enabled = true) {
  const api = useApi()
  const q = useInfiniteQuery({
    queryKey: [...key, query],
    enabled,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => api.get<Page<T>>(path, { limit: 50, ...query, cursor: pageParam }),
    getNextPageParam: (last) => last.next_cursor ?? null,
  })
  return { ...q, items: q.data?.pages.flatMap((p) => p.items) ?? [] }
}

// Uživatelé pro zobrazení vlastníka a výběr nového (ADR-90).
export function useUsers() {
  const api = useApi()
  const q = useQuery({ queryKey: ['users'], queryFn: () => api.get<{ items: User[] }>('/v1/users'), staleTime: 300_000 })
  const byId = new Map((q.data?.items ?? []).map((u) => [u.id, u]))
  return { ...q, users: q.data?.items ?? [], nameOf: (id: string | null | undefined) => (id ? (byId.get(id)?.display_name ?? '') : '') }
}
