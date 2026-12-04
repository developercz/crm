import { createContext, useContext, type ReactNode } from 'react'
import type { User } from '../api/types'

// Přihlášený uživatel. UI skrývá jen akce bez oprávnění, o ostatním rozhoduje API (UX 1).
// refresh znovu načte uživatele, jeho jazyk a texty, například po změně jazyka v profilu.
export type Session = { user: User; can(permission: string): boolean; logout(): void; refresh(): void }

const SessionContext = createContext<Session | null>(null)

export function SessionProvider({ value, children }: { value: Session; children: ReactNode }) {
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
}

export function useSession(): Session {
  const s = useContext(SessionContext)
  if (!s) throw new Error('useSession mimo SessionProvider')
  return s
}

// Session tam, kde komponenta může běžet i mimo přihlášení, například hlášení chyby.
export function useOptionalSession(): Session | null {
  return useContext(SessionContext)
}
