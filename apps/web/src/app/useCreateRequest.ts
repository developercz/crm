import { useEffect } from 'react'
import { useLocation, useNavigate } from 'react-router'

export type CreateRequestState = { create: true }

// Tlačítko Nový v liště přejde na oblast se stavem create (UX 3). Pohled pak otevře svůj dialog založení.
// Stav se po převzetí smaže, aby návrat zpět dialog znovu neotevřel.
export function useCreateRequest(open: () => void) {
  const location = useLocation()
  const navigate = useNavigate()
  const requested = (location.state as CreateRequestState | null)?.create === true
  useEffect(() => {
    if (!requested) return
    open()
    void navigate(location.pathname + location.search, { replace: true, state: null })
    // Spouští se jen při novém požadavku, open a navigate se mezi vykresleními mění.
  }, [location.key, requested])
}
