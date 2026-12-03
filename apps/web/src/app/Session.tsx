import { createContext, useContext, type ReactNode } from 'react'
import type { User } from '../api/types'

// Přihlášený uživatel. UI skrývá jen akce bez oprávnění, o ostatním rozhoduje API (UX 1).
export type Session = { user: User; can(permission: string): boolean; logout(): void }

const SessionContext = createContext<Session | null>(null)

export function SessionProvider({ value, children }: { value: Session; children: ReactNode }) {
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
}

export function useSession(): Session {
  const s = useContext(SessionContext)
  if (!s) throw new Error('useSession mimo SessionProvider')
  return s
}
