import { useEffect } from 'react'
import type { SearchType } from '../../api/types'
import { useOptionalSession } from '../../app/Session'

// Nedávno zobrazené záznamy (UX 5, ADR-125). Pamatuje si je jen prohlížeč, server nic neukládá.
// Klíč nese id uživatele, aby jiný uživatel na stejném počítači neviděl cizí seznam. Odhlášení seznam smaže.
export type RecentEntry = { type: SearchType; id: string; title: string }

const PREFIX = 'crm.recent.'
export const RECENT_LIMIT = 20

const keyOf = (userId: string) => `${PREFIX}${userId}`

export function readRecent(userId: string): RecentEntry[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(keyOf(userId)) ?? '[]')
    return Array.isArray(parsed)
      ? parsed.filter((e): e is RecentEntry => typeof e?.id === 'string' && typeof e?.type === 'string' && typeof e?.title === 'string')
      : []
  } catch {
    return []
  }
}

export function rememberRecent(userId: string, entry: RecentEntry) {
  const rest = readRecent(userId).filter((e) => !(e.type === entry.type && e.id === entry.id))
  localStorage.setItem(keyOf(userId), JSON.stringify([entry, ...rest].slice(0, RECENT_LIMIT)))
}

export function clearRecent() {
  for (const key of Object.keys(localStorage)) if (key.startsWith(PREFIX)) localStorage.removeItem(key)
}

// Stránka záznamu se zapíše po načtení a při změně názvu, takže seznam ukazuje aktuální název.
export function useRecordVisit(type: SearchType, id: string, title: string) {
  const session = useOptionalSession()
  const userId = session?.user.id
  useEffect(() => {
    if (userId && title) rememberRecent(userId, { type, id, title })
  }, [userId, type, id, title])
}
