import { createContext, useContext, type ReactNode } from 'react'
import type { Api } from './client'
import type { Schemas } from './client'

export type Session = { user: Schemas['CurrentUser']; can(permission: string): boolean }

const ApiContext = createContext<{ api: Api; session: Session } | null>(null)

export function ApiProvider({ api, session, children }: { api: Api; session: Session; children: ReactNode }) {
  return <ApiContext.Provider value={{ api, session }}>{children}</ApiContext.Provider>
}

export function useApi(): Api {
  const v = useContext(ApiContext)
  if (!v) throw new Error('useApi mimo ApiProvider')
  return v.api
}

export function useSession(): Session {
  const v = useContext(ApiContext)
  if (!v) throw new Error('useSession mimo ApiProvider')
  return v.session
}
