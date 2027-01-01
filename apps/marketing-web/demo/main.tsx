import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from '../src/app/App'
import { fakeApi, type DeliveryScenario } from '../test/fakeApi'
import '../src/styles/app.css'

// Ukázka bez backendu a bez přihlášení nad testovacím API v paměti (pnpm --filter @crm/marketing-web demo). Do produkčního
// buildu se nedostane, ten staví jen index.html. Parametr as=analyst přihlásí roli jen pro čtení, parametr delivery volí
// scénář obrazovky Stav doručení (active, slowed, paused, blocked).
const params = new URLSearchParams(window.location.search)
const SCENARIOS: DeliveryScenario[] = ['active', 'slowed', 'paused', 'blocked']
const delivery = SCENARIOS.find((s) => s === params.get('delivery')) ?? 'active'
const { api } = fakeApi({ role: params.get('as') === 'analyst' ? 'analyst' : 'admin', delivery })
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App api={api} logout={() => undefined} initialPath={params.get('path') ?? '/'} crmWebUrl="https://crm.example.cz" />
  </StrictMode>,
)
