import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from '../src/app/App'
import { fakeApi } from '../test/fakeApi'
import { ApiError } from '../src/api/client'
import '../src/styles/base.css'

// Ukázkový režim jen pro vývojový server (pnpm --filter @crm/web demo). UI běží nad testovacím API v paměti,
// bez přihlášení a bez backendu. Do produkčního buildu se nedostane, ten staví jen index.html.
const PERMISSIONS = [
  'crm:accounts:read', 'crm:accounts:write', 'crm:contacts:read', 'crm:contacts:write', 'crm:leads:read', 'crm:leads:write', 'crm:leads:reopen',
  'crm:deals:read', 'crm:deals:write', 'crm:deals:reopen', 'crm:processes:read', 'crm:processes:write', 'crm:processes:manage',
  'crm:attachments:read', 'crm:attachments:write', 'crm:activities:read', 'crm:activities:write', 'crm:tasks:read', 'crm:tasks:write', 'crm:settings:admin', 'crm:users:read', 'crm:audit:read',
  'crm:privacy:request', 'crm:privacy:approve',
]
const params = new URLSearchParams(window.location.search)
const start = params.get('path') ?? '/accounts'
// Upozornění na nového držitele citlivého oprávnění s odkazem do auditu (ADR-165).
const NOTIFICATIONS = [
  { id: '99000000-0000-4000-8000-000000000010', kind: 'sensitive_access_granted' as const, entity_type: 'user' as const, entity_id: '00000000-0000-4000-8000-000000000002', details: {}, created_at: '2026-12-04T07:00:00Z', read_at: null },
]
const { api, imports, failNext } = fakeApi({ permissions: PERMISSIONS, notifications: NOTIFICATIONS, blobDownloads: true })
// Test v prohlížeči ověří hlášku a zakázanou akci po odpovědi 429 (ADR-163). Parametr limit429 nese metodu a cestu,
// například POST /v1/tasks, a retry_after počet sekund. Další požadavek na stejnou cestu už projde.
const limited = params.get('limit429')
if (limited) {
  const seconds = Number(params.get('retry_after') ?? '3')
  failNext.set(limited, new ApiError(429, { type: 'https://crm.example.cz/problems/rate-limited', title: 'Překročen limit požadavků', status: 429 }, false, seconds))
}
// Pracovník běhů importu jako na serveru: každou sekundu posune čekající a běžící běhy (ADR-143).
setInterval(imports.advance, 1000)

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App api={api} logout={() => window.location.reload()} initialPath={start} />
  </StrictMode>,
)
