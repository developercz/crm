import { useEffect, useRef, useState, type ReactNode } from 'react'
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider, createBrowserRouter, createMemoryRouter, type RouteObject } from 'react-router'
import { ApiProvider, useApi } from '../api/ApiContext'
import { ApiError, type Api } from '../api/client'
import { RateLimitProvider, RateLimitState, noteRateLimit } from '../api/rateLimit'
import type { FeatureFlag, MessageBundle, User } from '../api/types'
import { isSupportedTimeZone } from '@crm/i18n-runtime'
import { I18nProvider, createI18n, type I18n } from '../i18n/I18n'
import { SessionProvider, type Session } from './Session'
import { Home, Shell } from './Shell'
import { clearRecent } from '../features/search/recent'
import { NotFound } from '../components/NotFound'

// Obrazovky se načítají až při prvním otevření, aby úvodní načtení neslo jen rozvržení a sdílené knihovny (ADR-111).
const screen = (load: () => Promise<Record<string, unknown>>, name: string) => async () => ({ Component: (await load())[name] as () => ReactNode })

export const routes: RouteObject[] = [
  {
    element: <Shell />,
    children: [
      { index: true, element: <Home /> },
      { path: 'accounts', lazy: screen(() => import('../features/accounts/AccountsView'), 'AccountsView') },
      { path: 'accounts/:id', lazy: screen(() => import('../features/accounts/AccountPage'), 'AccountPage') },
      { path: 'contacts', lazy: screen(() => import('../features/contacts/ContactsView'), 'ContactsView') },
      { path: 'contacts/:id', lazy: screen(() => import('../features/contacts/ContactPage'), 'ContactPage') },
      { path: 'leads', lazy: screen(() => import('../features/leads/LeadsView'), 'LeadsView') },
      { path: 'leads/:id', lazy: screen(() => import('../features/leads/LeadPage'), 'LeadPage') },
      { path: 'deals', lazy: screen(() => import('../features/deals/DealsView'), 'DealsView') },
      { path: 'deals/:id', lazy: screen(() => import('../features/deals/DealPage'), 'DealPage') },
      { path: 'duplicates', lazy: screen(() => import('../features/dedupe/DuplicatesPage'), 'DuplicatesPage') },
      { path: 'tasks', lazy: screen(() => import('../features/tasks/TasksView'), 'TasksView') },
      { path: 'work', lazy: screen(() => import('../features/processes/WorkQueue'), 'WorkQueue') },
      { path: 'processes/:id', lazy: screen(() => import('../features/processes/ProcessPage'), 'ProcessPage') },
      { path: 'reports', lazy: screen(() => import('../features/reports/ReportsView'), 'ReportsView') },
      { path: 'reports/new', lazy: screen(() => import('../features/reports/ReportEditor'), 'ReportEditorPage') },
      { path: 'reports/:id', lazy: screen(() => import('../features/reports/ReportPage'), 'ReportPage') },
      { path: 'reports/:id/edit', lazy: screen(() => import('../features/reports/ReportEditor'), 'ReportEditorPage') },
      { path: 'dashboards', lazy: screen(() => import('../features/dashboards/DashboardsView'), 'DashboardsView') },
      { path: 'dashboards/new', lazy: screen(() => import('../features/dashboards/DashboardEditor'), 'DashboardEditorPage') },
      { path: 'dashboards/:id', lazy: screen(() => import('../features/dashboards/DashboardPage'), 'DashboardPage') },
      { path: 'dashboards/:id/edit', lazy: screen(() => import('../features/dashboards/DashboardEditor'), 'DashboardEditorPage') },
      {
        path: 'settings',
        lazy: screen(() => import('../features/settings/SettingsLayout'), 'SettingsLayout'),
        children: [
          { index: true, lazy: screen(() => import('../features/settings/SettingsLayout'), 'SettingsIndex') },
          { path: 'policies', lazy: screen(() => import('../features/settings/PoliciesPage'), 'PoliciesPage') },
          { path: 'reason-codes', lazy: screen(() => import('../features/settings/ReasonCodesPage'), 'ReasonCodesPage') },
          { path: 'custom-fields', lazy: screen(() => import('../features/settings/CustomFieldsPage'), 'CustomFieldsPage') },
          { path: 'validation-rules', lazy: screen(() => import('../features/settings/ValidationRulesPage'), 'ValidationRulesPage') },
          { path: 'page-layouts', lazy: screen(() => import('../features/settings/PageLayoutsPage'), 'PageLayoutsPage') },
          { path: 'lead-conversion', lazy: screen(() => import('../features/settings/ConversionMappingPage'), 'ConversionMappingPage') },
          { path: 'pipelines', lazy: screen(() => import('../features/settings/PipelinesPage'), 'PipelinesPage') },
          { path: 'discount-rules', lazy: screen(() => import('../features/settings/DiscountRulesPage'), 'DiscountRulesPage') },
          { path: 'definitions', lazy: screen(() => import('../features/settings/DefinitionsPage'), 'DefinitionsPage') },
          { path: 'definitions/:id', lazy: screen(() => import('../features/settings/DefinitionsPage'), 'DefinitionEditorPage') },
          { path: 'privacy', lazy: screen(() => import('../features/settings/PrivacyPage'), 'PrivacyPage') },
          { path: 'languages', lazy: screen(() => import('../features/settings/LanguagesPage'), 'LanguagesPage') },
          { path: 'languages/:code', lazy: screen(() => import('../features/settings/LanguagesPage'), 'TranslationEditorPage') },
          { path: 'mail', lazy: screen(() => import('../features/settings/MailVisibilityPage'), 'MailVisibilityPage') },
          { path: 'calendars', lazy: screen(() => import('../features/settings/CalendarsPage'), 'CalendarsPage') },
          { path: 'calendars/:id', lazy: screen(() => import('../features/settings/CalendarsPage'), 'CalendarEditorPage') },
          { path: 'exchange-rates', lazy: screen(() => import('../features/settings/ExchangeRatesPage'), 'ExchangeRatesPage') },
          { path: 'audit', lazy: screen(() => import('../features/settings/AuditPage'), 'AuditPage') },
          { path: 'org', lazy: screen(() => import('../features/settings/OrgPage'), 'OrgPage') },
          { path: 'roles', lazy: screen(() => import('../features/settings/RolesPage'), 'RolesPage') },
          { path: 'features', lazy: screen(() => import('../features/settings/FeaturesPage'), 'FeaturesPage') },
          { path: 'config', lazy: screen(() => import('../features/settings/ConfigPage'), 'ConfigPage') },
          { path: 'config/imports/:id', lazy: screen(() => import('../features/settings/ConfigPage'), 'ConfigImportPage') },
          { path: 'integrations', lazy: screen(() => import('../features/settings/IntegrationsPage'), 'IntegrationsPage') },
          { path: 'integrations/subscriptions/:id', lazy: screen(() => import('../features/settings/IntegrationsPage'), 'WebhookSubscriptionPage') },
          { path: 'integrations/:id', lazy: screen(() => import('../features/settings/IntegrationsPage'), 'IntegrationClientPage') },
          { path: 'import', lazy: screen(() => import('../features/settings/ImportPage'), 'ImportPage') },
          { path: 'import/sources/:source', lazy: screen(() => import('../features/settings/ImportSourcePage'), 'ImportSourcePage') },
          { path: 'import/runs/:id', lazy: screen(() => import('../features/settings/ImportRunPage'), 'ImportRunPage') },
          { path: 'pipelines/:id', lazy: screen(() => import('../features/settings/PipelinesPage'), 'PipelineEditorPage') },
        ],
      },
      { path: '*', element: <NotFound /> },
    ],
  },
]

// Data pro start aplikace. Po odpovědi 429 se opakuje jen to, co ještě nepřišlo (viz Bootstrap).
type BootData = {
  user: User
  bundle: MessageBundle
  policies: { values: Record<string, unknown> }
  features: { items: FeatureFlag[] }
}

// Načte uživatele, jeho jazyk, texty a časové pásmo firmy. Do té doby ukazuje jen neutrální stav bez textu.
function Bootstrap({ logout, children }: { logout(): void; children: (s: { session: Session; i18n: I18n }) => ReactNode }) {
  const api = useApi()
  const [state, setState] = useState<{ session: Session; i18n: I18n } | { error: unknown } | null>(null)
  const [generation, setGeneration] = useState(0)
  // Opakování po 429 nemění generaci. Odpovědi, které už přišly, se drží v partial a neposílají se znovu. Jinak by
  // každé opakování čerpalo celou dávku požadavků a s malým limitem by se aplikace nenačetla nikdy (ADR-163).
  const [attempt, setAttempt] = useState(0)
  const partial = useRef<Partial<BootData>>({})
  useEffect(() => {
    let alive = true
    const cached = partial.current
    const load = async <K extends keyof BootData>(key: K, fetch: () => Promise<BootData[K]>): Promise<BootData[K]> => {
      const hit = cached[key]
      if (hit !== undefined) return hit
      const value = await fetch()
      cached[key] = value
      return value
    }
    ;(async () => {
      const user = await load('user', () => api.get<User>('/v1/users/me'))
      const locale = user.effective_locale ?? 'cs-CZ'
      const [bundle, policies, features] = await Promise.all([
        load('bundle', () => api.get<MessageBundle>(`/v1/i18n/messages/${encodeURIComponent(locale)}`)),
        load('policies', () => api.get<{ values: Record<string, unknown> }>('/v1/settings/policies')),
        load('features', () => api.get<{ items: FeatureFlag[] }>('/v1/settings/features')),
      ])
      // Další načtení (refresh) musí vzít aktuální data, ne odpovědi z tohoto startu.
      partial.current = {}
      const permissions = new Set(user.permissions ?? [])
      // Neznámý modul nebo funkce bez flagu se bere jako zapnutý, o skutečném stavu rozhoduje API (ADR-137).
      const flags = new Map(features.items.map((f) => [f.key, f.enabled]))
      // Odhlášení smaže i nedávno zobrazené záznamy, aby na sdíleném počítači nezůstaly (ADR-125).
      const session: Session = {
        user,
        can: (p) => permissions.has(p),
        moduleEnabled: (id) => flags.get(`module.${id}`) ?? true,
        featureEnabled: (key) => flags.get(`feature.${key}`) ?? false,
        logout: () => {
          clearRecent()
          logout()
        },
        refresh: () => {
          partial.current = {}
          setGeneration((g) => g + 1)
        },
      }
      // Okamžiky a pole data a času v efektivním pásmu uživatele z API (ADR-180). Pásmo, které prohlížeč nezná, nahradí
      // pásmo firmy, aby aplikace naběhla.
      const companyZone = String(policies.values.company_timezone ?? 'Europe/Prague')
      const zone = user.effective_time_zone && isSupportedTimeZone(user.effective_time_zone) ? user.effective_time_zone : companyZone
      const i18n = createI18n(locale, zone, bundle.messages)
      document.documentElement.lang = locale
      if (alive) setState({ session, i18n })
    })().catch((error: unknown) => alive && setState({ error }))
    return () => {
      alive = false
    }
  }, [api, logout, generation, attempt])
  // Odpověď 429 při startu (ADR-163) není konečná chyba. Načtení se zopakuje po Retry-After, jinak by uživatel zůstal
  // na holém hlášení bez aplikace, dokud stránku sám nenačte znovu. Klient API už jednou krátké čekání zopakoval.
  const retryAfter = state && 'error' in state && state.error instanceof ApiError && state.error.status === 429 ? state.error.retryAfter : null
  useEffect(() => {
    if (retryAfter === null) return
    const timer = setTimeout(() => setAttempt((a) => a + 1), retryAfter * 1000)
    return () => clearTimeout(timer)
  }, [retryAfter, state])
  if (!state) return <div className="boot" aria-busy="true" />
  if ('error' in state) {
    // Bez textů z API nelze zobrazit přeložené hlášení. API ale vrací přeložený titulek chyby.
    const title = state.error instanceof ApiError ? state.error.problem.title : String(state.error)
    return (
      <div role="alert" className="boot" aria-busy={retryAfter !== null}>
        {title}
      </div>
    )
  }
  return <>{children(state)}</>
}

export type AppProps = { api: Api; logout(): void; initialPath?: string }

export function App({ api, logout, initialPath }: AppProps) {
  // Odpověď 429 kdekoli v aplikaci zakáže akce do konce Retry-After (ADR-163).
  const [rateLimit] = useState(() => new RateLimitState())
  const [queryClient] = useState(
    () =>
      new QueryClient({
        queryCache: new QueryCache({ onError: (e) => noteRateLimit(rateLimit, e) }),
        mutationCache: new MutationCache({ onError: (e) => noteRateLimit(rateLimit, e) }),
        defaultOptions: { queries: { retry: (n, e) => !(e instanceof ApiError) && n < 2, staleTime: 30_000 } },
      }),
  )
  const [router] = useState(() => (initialPath ? createMemoryRouter(routes, { initialEntries: [initialPath] }) : createBrowserRouter(routes)))
  return (
    <ApiProvider api={api}>
      <RateLimitProvider state={rateLimit}>
        <QueryClientProvider client={queryClient}>
          <Bootstrap logout={logout}>
            {({ session, i18n }) => (
              <I18nProvider value={i18n}>
                <SessionProvider value={session}>
                  <RouterProvider router={router} />
                </SessionProvider>
              </I18nProvider>
            )}
          </Bootstrap>
        </QueryClientProvider>
      </RateLimitProvider>
    </ApiProvider>
  )
}
