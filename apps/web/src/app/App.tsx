import { useEffect, useState, type ReactNode } from 'react'
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider, createBrowserRouter, createMemoryRouter, Navigate, type RouteObject } from 'react-router'
import { ApiProvider, useApi } from '../api/ApiContext'
import { ApiError, type Api } from '../api/client'
import { RateLimitProvider, RateLimitState, noteRateLimit } from '../api/rateLimit'
import type { FeatureFlag, MessageBundle, User } from '../api/types'
import { I18nProvider, createI18n, type I18n } from '../i18n/I18n'
import { SessionProvider, type Session } from './Session'
import { Shell } from './Shell'
import { clearRecent } from '../features/search/recent'
import { NotFound } from '../components/NotFound'

// Obrazovky se načítají až při prvním otevření, aby úvodní načtení neslo jen rozvržení a sdílené knihovny (ADR-111).
const screen = (load: () => Promise<Record<string, unknown>>, name: string) => async () => ({ Component: (await load())[name] as () => ReactNode })

export const routes: RouteObject[] = [
  {
    element: <Shell />,
    children: [
      { index: true, element: <Navigate to="/accounts" replace /> },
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
      {
        path: 'settings',
        lazy: screen(() => import('../features/settings/SettingsLayout'), 'SettingsLayout'),
        children: [
          { index: true, lazy: screen(() => import('../features/settings/SettingsLayout'), 'SettingsIndex') },
          { path: 'policies', lazy: screen(() => import('../features/settings/PoliciesPage'), 'PoliciesPage') },
          { path: 'reason-codes', lazy: screen(() => import('../features/settings/ReasonCodesPage'), 'ReasonCodesPage') },
          { path: 'pipelines', lazy: screen(() => import('../features/settings/PipelinesPage'), 'PipelinesPage') },
          { path: 'discount-rules', lazy: screen(() => import('../features/settings/DiscountRulesPage'), 'DiscountRulesPage') },
          { path: 'definitions', lazy: screen(() => import('../features/settings/DefinitionsPage'), 'DefinitionsPage') },
          { path: 'definitions/:id', lazy: screen(() => import('../features/settings/DefinitionsPage'), 'DefinitionEditorPage') },
          { path: 'privacy', lazy: screen(() => import('../features/settings/PrivacyPage'), 'PrivacyPage') },
          { path: 'languages', lazy: screen(() => import('../features/settings/LanguagesPage'), 'LanguagesPage') },
          { path: 'languages/:code', lazy: screen(() => import('../features/settings/LanguagesPage'), 'TranslationEditorPage') },
          { path: 'mail', lazy: screen(() => import('../features/settings/MailVisibilityPage'), 'MailVisibilityPage') },
          { path: 'audit', lazy: screen(() => import('../features/settings/AuditPage'), 'AuditPage') },
          { path: 'org', lazy: screen(() => import('../features/settings/OrgPage'), 'OrgPage') },
          { path: 'roles', lazy: screen(() => import('../features/settings/RolesPage'), 'RolesPage') },
          { path: 'features', lazy: screen(() => import('../features/settings/FeaturesPage'), 'FeaturesPage') },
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

// Načte uživatele, jeho jazyk, texty a časové pásmo firmy. Do té doby ukazuje jen neutrální stav bez textu.
function Bootstrap({ logout, children }: { logout(): void; children: (s: { session: Session; i18n: I18n }) => ReactNode }) {
  const api = useApi()
  const [state, setState] = useState<{ session: Session; i18n: I18n } | { error: unknown } | null>(null)
  const [generation, setGeneration] = useState(0)
  useEffect(() => {
    let alive = true
    ;(async () => {
      const user = await api.get<User>('/v1/users/me')
      const locale = user.effective_locale ?? 'cs-CZ'
      const [bundle, policies, features] = await Promise.all([
        api.get<MessageBundle>(`/v1/i18n/messages/${encodeURIComponent(locale)}`),
        api.get<{ values: Record<string, unknown> }>('/v1/settings/policies'),
        api.get<{ items: FeatureFlag[] }>('/v1/settings/features'),
      ])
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
        refresh: () => setGeneration((g) => g + 1),
      }
      const i18n = createI18n(locale, String(policies.values.company_timezone ?? 'Europe/Prague'), bundle.messages)
      document.documentElement.lang = locale
      if (alive) setState({ session, i18n })
    })().catch((error: unknown) => alive && setState({ error }))
    return () => {
      alive = false
    }
  }, [api, logout, generation])
  if (!state) return <div className="boot" aria-busy="true" />
  if ('error' in state) {
    // Bez textů z API nelze zobrazit přeložené hlášení. API ale vrací přeložený titulek chyby.
    const title = state.error instanceof ApiError ? state.error.problem.title : String(state.error)
    return (
      <div role="alert" className="boot">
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
