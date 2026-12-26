import { Navigate, NavLink, Outlet, useHref, useNavigate } from 'react-router'
import { Button, Menu, MenuItem, MenuTrigger, Popover, RouterProvider as AriaRouter } from 'react-aria-components'
import { useT } from '../i18n/I18n'
import { useSession } from './Session'
import { GlobalSearch } from '../features/search/GlobalSearch'
import { NotificationBell } from '../features/notifications/NotificationBell'
import { LanguageDialog } from '../features/profile/LanguageDialog'
import { DensityDialog } from '../features/profile/DensityDialog'
import { TimeZoneDialog } from '../features/profile/TimeZoneDialog'
import { applyDensity, storedDensity } from '../features/profile/density'
import { ShortcutsDialog } from '../features/shortcuts/ShortcutsDialog'
import { useShortcuts } from '../features/shortcuts/useShortcuts'
import { useWorkCount } from '../features/processes/useWorkCount'
import { useCallback, useEffect, useState, useRef } from 'react'
import type { CreateRequestState } from './useCreateRequest'
import { useRouteFocus } from './useRouteFocus'
import { visibleSections } from '../features/settings/sections'
import styles from './Shell.module.css'

// Oblasti navigace. Položka se zobrazí jen s oprávněním ke čtení (UX 3). Přibývají s dalšími obrazovkami.
// Položka se zobrazí s kterýmkoli z uvedených oprávnění. Oblast modulu vypnutého kill switchem se skryje (ADR-137).
// Modul se uvádí jen u oblastí modulů, které lze vypnout. Doménové jádro vypnout nejde (ADR-155).
// Nastavení se zobrazí, když uživatel smí otevřít aspoň jeden jeho oddíl (sections.ts), kurzy čte každý přihlášený.
const AREAS: { path: string; key: string; permissions: string[]; module?: string }[] = [
  { path: '/work', key: 'nav.work', permissions: ['crm:processes:read'] },
  { path: '/tasks', key: 'nav.tasks', permissions: ['crm:tasks:read'], module: 'tasks' },
  { path: '/accounts', key: 'nav.accounts', permissions: ['crm:accounts:read'] },
  { path: '/contacts', key: 'nav.contacts', permissions: ['crm:contacts:read'] },
  { path: '/leads', key: 'nav.leads', permissions: ['crm:leads:read'] },
  { path: '/deals', key: 'nav.deals', permissions: ['crm:deals:read'] },
  { path: '/duplicates', key: 'nav.duplicates', permissions: ['crm:dedupe:decide'] },
  // Reporty jsou rozšíření s kill switchem (ADR-183). Role readonly je jen spouští, vytvoření hlídá obrazovka.
  { path: '/reports', key: 'nav.reports', permissions: ['crm:reports:read'], module: 'reports' },
  // Dashboardy jsou část modulu reports se stejnými oprávněními a kill switchem (ADR-190).
  { path: '/dashboards', key: 'nav.dashboards', permissions: ['crm:reports:read'], module: 'reports' },
]
const SETTINGS_AREA = { path: '/settings', key: 'nav.settings' }

// Položky tlačítka Nový v liště. Nabídnou se podle oprávnění k zápisu (UX 3). Patří doménovému jádru, které vypnout
// nejde (ADR-155), proto flag modulu nepotřebují.
const CREATE = [
  { path: '/accounts', type: 'accounts', permission: 'crm:accounts:write' },
  { path: '/contacts', type: 'contacts', permission: 'crm:contacts:write' },
  { path: '/leads', type: 'leads', permission: 'crm:leads:write' },
  { path: '/deals', type: 'deals', permission: 'crm:deals:write' },
]
const COLLAPSED_KEY = 'crm.nav.collapsed'

// Oblasti navigace, které uživatel smí otevřít.
function visibleAreas(can: (permission: string) => boolean, moduleEnabled: (module: string) => boolean) {
  const areas: { path: string; key: string }[] = AREAS.filter((a) => a.permissions.some(can) && (!a.module || moduleEnabled(a.module)))
  return visibleSections({ can, moduleEnabled }).length ? [...areas, SETTINGS_AREA] : areas
}

// Úvodní stránka. Firmy, pokud je uživatel smí číst, jinak první oblast navigace, kterou otevřít smí. Posuzovatel smluv
// s rolí legal firmy nečte a začíná v Ke zpracování (ADR-174).
export function Home() {
  const { can, moduleEnabled } = useSession()
  const areas = visibleAreas(can, moduleEnabled)
  const home = areas.find((a) => a.path === '/accounts') ?? areas[0]
  return <Navigate to={home?.path ?? '/accounts'} replace />
}

export function Shell() {
  const t = useT()
  const { user, can, moduleEnabled, logout } = useSession()
  const navigate = useNavigate()
  const [language, setLanguage] = useState(false)
  const [help, setHelp] = useState(false)
  const [density, setDensity] = useState(false)
  const [timeZone, setTimeZone] = useState(false)
  useEffect(() => applyDensity(storedDensity()), [])
  const work = useWorkCount()
  // Sbalení navigace na širokém displeji se pamatuje v prohlížeči, nabídka na úzkém se zavře výběrem oblasti.
  const [collapsed, setCollapsed] = useState(() => window.localStorage.getItem(COLLAPSED_KEY) === 'true')
  const [menuOpen, setMenuOpen] = useState(false)
  const toggleCollapsed = () => {
    window.localStorage.setItem(COLLAPSED_KEY, String(!collapsed))
    setCollapsed(!collapsed)
  }
  const creatable = CREATE.filter((c) => can(c.permission))
  const mainRef = useRef<HTMLElement>(null)
  useRouteFocus(mainRef, t('app.title'))
  useShortcuts(useCallback(() => setHelp(true), []))
  // Odkazy v komponentách React Aria (řádky tabulek) navigují přes router bez načtení stránky.
  return (
    <AriaRouter navigate={(to) => void navigate(to)} useHref={useHref}>
      <div className={`${styles.shell} ${collapsed ? styles.collapsed : ''} ${menuOpen ? styles.menuOpen : ''}`}>
        <a className={styles.skip} href="#content">
          {t('common.skip_to_content')}
        </a>
        <header className={styles.bar}>
          <Button className={styles.menuButton} aria-expanded={menuOpen} aria-controls="main-nav" onPress={() => setMenuOpen(!menuOpen)}>
            {t('shell.menu')}
          </Button>
          <span className={styles.logo}>{t('app.title')}</span>
          {moduleEnabled('search') ? <GlobalSearch /> : null}
          <div className={styles.barEnd}>
            {creatable.length ? (
              <MenuTrigger>
                <Button className={styles.profile}>{t('shell.new')}</Button>
                <Popover className={styles.popover}>
                  <Menu className={styles.menu} onAction={(key) => void navigate(String(key), { state: { create: true } satisfies CreateRequestState })}>
                    {creatable.map((c) => (
                      <MenuItem key={c.path} id={c.path} className={styles.menuItem}>
                        {t('shell.new_item', { type: c.type })}
                      </MenuItem>
                    ))}
                  </Menu>
                </Popover>
              </MenuTrigger>
            ) : null}
            {moduleEnabled('notifications') ? <NotificationBell /> : null}
            <MenuTrigger>
              <Button className={styles.profile} aria-label={t('shell.profile_menu', { name: user.display_name })}>
                {user.display_name}
              </Button>
              <Popover className={styles.popover}>
                <Menu className={styles.menu} onAction={(key) => (key === 'logout' ? logout() : key === 'shortcuts' ? setHelp(true) : key === 'density' ? setDensity(true) : key === 'time_zone' ? setTimeZone(true) : setLanguage(true))}>
                  <MenuItem id="language" className={styles.menuItem}>
                    {t('profile.language')}
                  </MenuItem>
                  <MenuItem id="time_zone" className={styles.menuItem}>
                    {t('profile.time_zone')}
                  </MenuItem>
                  <MenuItem id="density" className={styles.menuItem}>
                {t('profile.density')}
              </MenuItem>
              <MenuItem id="shortcuts" className={styles.menuItem}>
                    {t('shortcuts.title')}
                  </MenuItem>
                  <MenuItem id="logout" className={styles.menuItem}>
                    {t('shell.logout')}
                  </MenuItem>
                </Menu>
              </Popover>
            </MenuTrigger>
          </div>
        </header>
        <nav id="main-nav" className={styles.nav} aria-label={t('shell.navigation')}>
          <Button className={styles.collapse} aria-pressed={collapsed} onPress={toggleCollapsed}>
            <span aria-hidden="true">{collapsed ? '»' : '«'}</span>
            <span className={collapsed ? 'visually-hidden' : undefined}>{t('shell.collapse')}</span>
          </Button>
          <ul>
            {visibleAreas(can, moduleEnabled).map((a) => (
              <li key={a.path}>
                <NavLink
                  to={a.path}
                  onClick={() => setMenuOpen(false)}
                  title={collapsed ? t(a.key) : undefined}
                  className={({ isActive }) => (isActive ? `${styles.navLink} ${styles.active}` : styles.navLink)}
                >
                  <span className={styles.short} aria-hidden="true">
                    {t(a.key).slice(0, 2)}
                  </span>
                  <span className={styles.label}>{t(a.key)}</span>
                  {a.path === '/work' && work && work.count > 0 ? (
                    <span className={styles.count}>
                      <span aria-hidden="true">{t('work.badge', { count: work.count, more: String(work.more) })}</span>
                      <span className="visually-hidden">, {t('work.count', { count: work.count, more: String(work.more) })}</span>
                    </span>
                  ) : null}
                </NavLink>
              </li>
            ))}
          </ul>
        </nav>
        {language ? <LanguageDialog onClose={() => setLanguage(false)} /> : null}
        {help ? <ShortcutsDialog onClose={() => setHelp(false)} /> : null}
      {density ? <DensityDialog onClose={() => setDensity(false)} /> : null}
        {timeZone ? <TimeZoneDialog onClose={() => setTimeZone(false)} /> : null}
        <main id="content" ref={mainRef} className={styles.content} tabIndex={-1}>
          <Outlet />
        </main>
      </div>
    </AriaRouter>
  )
}
