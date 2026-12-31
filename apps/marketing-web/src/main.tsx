import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { loadConfig } from './config'
import { createAuth } from './auth/auth'
import { createApi } from './api/client'
import { App } from './app/App'
import './styles/app.css'

async function start() {
  const config = await loadConfig()
  const auth = createAuth(config)
  const here = () => window.location.pathname + window.location.search
  if (window.location.pathname === '/auth/callback') window.history.replaceState(null, '', await auth.completeLogin())
  if (!(await auth.token())) {
    await auth.login(here())
    return
  }
  const api = createApi({ fetch: window.fetch.bind(window), token: () => auth.token(), unauthorized: () => void auth.login(here()) })
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App api={api} logout={() => void auth.logout()} crmWebUrl={config.crmWebUrl ?? null} />
    </StrictMode>,
  )
}

void start()
