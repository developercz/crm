import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from '../src/app/App'
import { fakeApi } from '../test/fakeApi'
import '../src/styles/app.css'

// Ukázka bez backendu a bez přihlášení nad testovacím API v paměti (pnpm --filter @crm/marketing-web demo). Do produkčního
// buildu se nedostane, ten staví jen index.html. Parametr as=analyst přihlásí roli jen pro čtení.
const params = new URLSearchParams(window.location.search)
const { api } = fakeApi({ role: params.get('as') === 'analyst' ? 'analyst' : 'admin' })
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App api={api} logout={() => undefined} initialPath={params.get('path') ?? '/'} crmWebUrl="https://crm.example.cz" />
  </StrictMode>,
)
