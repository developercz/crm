import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from '../src/app/App'
import { fakeApi } from '../test/fakeApi'
import '../src/styles/base.css'

// Ukázkový režim jen pro vývojový server (pnpm --filter @crm/web demo). UI běží nad testovacím API v paměti,
// bez přihlášení a bez backendu. Do produkčního buildu se nedostane, ten staví jen index.html.
const PERMISSIONS = [
  'crm:accounts:read', 'crm:accounts:write', 'crm:contacts:read', 'crm:contacts:write', 'crm:leads:read', 'crm:leads:write', 'crm:leads:reopen',
  'crm:deals:read', 'crm:deals:write', 'crm:deals:reopen', 'crm:processes:read', 'crm:processes:write', 'crm:processes:manage',
  'crm:attachments:read', 'crm:attachments:write', 'crm:activities:read', 'crm:activities:write', 'crm:tasks:read', 'crm:tasks:write', 'crm:settings:admin', 'crm:users:read',
]
const start = new URLSearchParams(window.location.search).get('path') ?? '/accounts'
const { api, imports } = fakeApi({ permissions: PERMISSIONS })
// Pracovník běhů importu jako na serveru: každou sekundu posune čekající a běžící běhy (ADR-143).
setInterval(imports.advance, 1000)

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App api={api} logout={() => window.location.reload()} initialPath={start} />
  </StrictMode>,
)
