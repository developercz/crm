import { useEffect, useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createBrowserRouter, createMemoryRouter, Navigate, NavLink, Outlet, RouterProvider, type RouteObject } from 'react-router'
import { ApiProvider, useSession, type Session } from '../api/ApiContext'
import type { Api, Schemas } from '../api/client'
import { createI18n, I18nProvider, useI18n, type I18n } from '../i18n/I18n'
import { SubscribersPage } from '../features/subscribers/SubscribersPage'
import { SubscriberPage } from '../features/subscribers/SubscriberPage'
import { PurposesPage } from '../features/purposes/PurposesPage'
import { FormsPage } from '../features/forms/FormsPage'
import { FormEditorPage } from '../features/forms/FormEditorPage'
import { SuppressionsPage } from '../features/suppressions/SuppressionsPage'
import { SettingsPage } from '../features/settings/SettingsPage'
import { CrmMappingsPage } from '../features/crmMappings/CrmMappingsPage'
import { ErasureRequestsPage } from '../features/privacy/ErasureRequestsPage'
import { TemplatesPage } from '../features/templates/TemplatesPage'
import { TemplateEditorPage } from '../features/templates/TemplateEditorPage'
import { SegmentsPage } from '../features/segments/SegmentsPage'
import { SegmentEditorPage } from '../features/segments/SegmentEditorPage'
import { CampaignsPage } from '../features/campaigns/CampaignsPage'
import { CampaignWizardPage } from '../features/campaigns/CampaignWizardPage'
import { CampaignPage } from '../features/campaigns/CampaignPage'
import { DeliveryStatusPage } from '../features/delivery/DeliveryStatusPage'
import { SequencesPage } from '../features/sequences/SequencesPage'
import { SequenceEditorPage } from '../features/sequences/SequenceEditorPage'
import { SequenceRunPage } from '../features/sequences/SequenceRunPage'
import { ScoringPage } from '../features/scoring/ScoringPage'
import { ScoringRulePage } from '../features/scoring/ScoringRulePage'

// Navigace Marketingu podle oprávnění z katalogu kontraktu. Položka bez oprávnění se nezobrazí, API ji stejně odmítne.
export const NAV = [
  { to: '/subscribers', key: 'web.nav.subscribers', permission: 'mk:subscribers:read' },
  { to: '/purposes', key: 'web.nav.purposes', permission: 'mk:purposes:read' },
  { to: '/forms', key: 'web.nav.forms', permission: 'mk:forms:read' },
  { to: '/templates', key: 'web.nav.templates', permission: 'mk:templates:read' },
  { to: '/segments', key: 'web.nav.segments', permission: 'mk:segments:read' },
  { to: '/campaigns', key: 'web.nav.campaigns', permission: 'mk:campaigns:read' },
  { to: '/sequences', key: 'web.nav.sequences', permission: 'mk:sequences:read' },
  { to: '/scoring', key: 'web.nav.scoring', permission: 'mk:scoring:read' },
  { to: '/delivery', key: 'web.nav.delivery', permission: 'mk:delivery:read' },
  { to: '/suppressions', key: 'web.nav.suppressions', permission: 'mk:suppressions:read' },
  { to: '/crm-mappings', key: 'web.nav.crm_mappings', permission: 'mk:mappings:read' },
  { to: '/erasure-requests', key: 'web.nav.erasure_requests', permission: 'mk:privacy:read' },
  { to: '/settings', key: 'web.nav.settings', permission: 'mk:settings:read' },
] as const

function Shell({ logout }: { logout(): void }) {
  const { t } = useI18n()
  const session = useSession()
  return (
    <div className="shell">
      <a className="skip" href="#main">
        {t('web.nav.skip')}
      </a>
      <header className="topbar">
        <span className="brand">{t('web.app.name')}</span>
        <span className="user">{session.user.display_name}</span>
        <button type="button" className="link-button" onClick={logout}>
          {t('web.nav.logout')}
        </button>
      </header>
      <nav className="sidenav" aria-label={t('web.nav.label')}>
        <ul>
          {NAV.filter((n) => session.can(n.permission)).map((n) => (
            <li key={n.to}>
              <NavLink to={n.to}>{t(n.key)}</NavLink>
            </li>
          ))}
        </ul>
      </nav>
      <main id="main" className="content">
        <Outlet />
      </main>
    </div>
  )
}

function Home() {
  const session = useSession()
  const first = NAV.find((n) => session.can(n.permission))
  const { t } = useI18n()
  return first ? <Navigate to={first.to} replace /> : <p>{t('web.app.no_access')}</p>
}

export function routes(logout: () => void): RouteObject[] {
  return [
    {
      element: <Shell logout={logout} />,
      children: [
        { index: true, element: <Home /> },
        { path: 'subscribers', element: <SubscribersPage /> },
        { path: 'subscribers/:id', element: <SubscriberPage /> },
        { path: 'purposes', element: <PurposesPage /> },
        { path: 'forms', element: <FormsPage /> },
        { path: 'forms/new', element: <FormEditorPage /> },
        { path: 'forms/:id', element: <FormEditorPage /> },
        { path: 'templates', element: <TemplatesPage /> },
        { path: 'templates/new', element: <TemplateEditorPage /> },
        { path: 'templates/:id', element: <TemplateEditorPage /> },
        { path: 'segments', element: <SegmentsPage /> },
        { path: 'segments/new', element: <SegmentEditorPage /> },
        { path: 'segments/:id', element: <SegmentEditorPage /> },
        { path: 'campaigns', element: <CampaignsPage /> },
        { path: 'campaigns/new', element: <CampaignWizardPage /> },
        { path: 'campaigns/:id', element: <CampaignPage /> },
        { path: 'sequences', element: <SequencesPage /> },
        { path: 'sequences/new', element: <SequenceEditorPage /> },
        { path: 'sequences/:id', element: <SequenceEditorPage /> },
        { path: 'sequence-runs/:id', element: <SequenceRunPage /> },
        { path: 'scoring', element: <ScoringPage /> },
        { path: 'scoring/rules/new', element: <ScoringRulePage /> },
        { path: 'scoring/rules/:id', element: <ScoringRulePage /> },
        { path: 'delivery', element: <DeliveryStatusPage /> },
        { path: 'suppressions', element: <SuppressionsPage /> },
        { path: 'crm-mappings', element: <CrmMappingsPage /> },
        { path: 'erasure-requests', element: <ErasureRequestsPage /> },
        { path: 'settings', element: <SettingsPage /> },
      ],
    },
  ]
}

export function App({ api, logout, initialPath, crmWebUrl = null }: { api: Api; logout(): void; initialPath?: string; crmWebUrl?: string | null }) {
  const [state, setState] = useState<{ session: Session; i18n: I18n } | { error: true } | null>(null)
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } }))
  useEffect(() => {
    void (async () => {
      try {
        const user = await api.get<Schemas['CurrentUser']>('/v1/me')
        const bundle = await api.get<Schemas['MessageBundle']>(`/v1/i18n/messages/${user.tenant.default_locale}`)
        setState({ session: { user, can: (p) => user.permissions.includes(p), crmWebUrl }, i18n: createI18n(bundle.locale, user.tenant.time_zone, bundle.messages) })
      } catch {
        setState({ error: true })
      }
    })()
  }, [api, crmWebUrl])
  const [router] = useState(() => (initialPath ? createMemoryRouter(routes(logout), { initialEntries: [initialPath] }) : createBrowserRouter(routes(logout))))
  if (!state) return <p role="status">…</p>
  // Bez textů z API se chyba ukáže jen jako stav bez textu v kódu, texty UI nesmí být natvrdo (ADR-96).
  if ('error' in state) return <div role="alert" aria-label="error" className="boot-error" />
  return (
    <I18nProvider value={state.i18n}>
      <ApiProvider api={api} session={state.session}>
        <QueryClientProvider client={client}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </ApiProvider>
    </I18nProvider>
  )
}
