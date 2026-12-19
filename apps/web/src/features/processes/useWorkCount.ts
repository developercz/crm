import { useQueries } from '@tanstack/react-query'
import { useApi } from '../../api/ApiContext'
import type { Page, ProcessInstance } from '../../api/types'
import { useSession } from '../../app/Session'

const LIMIT = 50
const QUEUES = [
  { queue: 'mine', permission: 'crm:processes:read' },
  { queue: 'role', permission: 'crm:processes:write' },
  { queue: 'unassigned', permission: 'crm:processes:manage' },
] as const

// Počet úkolů Ke zpracování pro navigaci (UX 3): přidělené, fronta rolí a bez řešitele podle oprávnění.
// Seznam nemá počítadlo, proto se načte první stránka každé fronty a nad limit se ukáže „50+“. Obnovuje se po minutě.
export function useWorkCount(): { count: number; more: boolean } | null {
  const api = useApi()
  const { can, moduleEnabled } = useSession()
  // Vypnutý modul podprocesů se nedotazuje, jeho operace vrací 503 (ADR-137).
  const visible = moduleEnabled('processes') ? QUEUES.filter((q) => can(q.permission)) : []
  const results = useQueries({
    queries: visible.map((q) => ({
      queryKey: ['processes', 'queue-count', q.queue],
      queryFn: () => api.get<Page<ProcessInstance>>('/v1/processes', { queue: q.queue, limit: LIMIT }),
      refetchInterval: 60_000,
      staleTime: 30_000,
    })),
  })
  if (!visible.length || results.some((r) => !r.data)) return null
  const count = results.reduce((sum, r) => sum + (r.data?.items.length ?? 0), 0)
  return { count: Math.min(count, LIMIT), more: count > LIMIT || results.some((r) => !!r.data?.next_cursor) }
}
