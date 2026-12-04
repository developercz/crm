import { NavLink, Outlet, useHref, useNavigate } from 'react-router'
import { Button, Menu, MenuItem, MenuTrigger, Popover, RouterProvider as AriaRouter } from 'react-aria-components'
import { useT } from '../i18n/I18n'
import { useSession } from './Session'
import { GlobalSearch } from '../features/search/GlobalSearch'
import { LanguageDialog } from '../features/profile/LanguageDialog'
import { ShortcutsDialog } from '../features/shortcuts/ShortcutsDialog'
import { useShortcuts } from '../features/shortcuts/useShortcuts'
import { useWorkCount } from '../features/processes/useWorkCount'
import { useCallback } from 'react'
import { useState } from 'react'
import styles from './Shell.module.css'

// Oblasti navigace. Položka se zobrazí jen s oprávněním ke čtení (UX 3). Přibývají s dalšími obrazovkami.
// Položka se zobrazí s kterýmkoli z uvedených oprávnění.
const AREAS = [
  { path: '/work', key: 'nav.work', permissions: ['crm:processes:read'] },
  { path: '/tasks', key: 'nav.tasks', permissions: ['crm:tasks:read'] },
  { path: '/accounts', key: 'nav.accounts', permissions: ['crm:accounts:read'] },
  { path: '/contacts', key: 'nav.contacts', permissions: ['crm:contacts:read'] },
  { path: '/leads', key: 'nav.leads', permissions: ['crm:leads:read'] },
  { path: '/deals', key: 'nav.deals', permissions: ['crm:deals:read'] },
  { path: '/duplicates', key: 'nav.duplicates', permissions: ['crm:dedupe:decide'] },
  { path: '/settings', key: 'nav.settings', permissions: ['crm:settings:admin', 'crm:i18n:translate', 'crm:privacy:request', 'crm:privacy:approve', 'crm:audit:read'] },
]

export function Shell() {
  const t = useT()
  const { user, can, logout } = useSession()
  const navigate = useNavigate()
  const [language, setLanguage] = useState(false)
  const [help, setHelp] = useState(false)
  const work = useWorkCount()
  useShortcuts(useCallback(() => setHelp(true), []))
  // Odkazy v komponentách React Aria (řádky tabulek) navigují přes router bez načtení stránky.
  return (
    <AriaRouter navigate={(to) => void navigate(to)} useHref={useHref}>
    <div className={styles.shell}>
      <a className={styles.skip} href="#content">
        {t('common.skip_to_content')}
      </a>
      <header className={styles.bar}>
        <span className={styles.logo}>{t('app.title')}</span>
        <GlobalSearch />
        <MenuTrigger>
          <Button className={styles.profile} aria-label={t('shell.profile_menu')}>
            {user.display_name}
          </Button>
          <Popover className={styles.popover}>
            <Menu className={styles.menu} onAction={(key) => (key === 'logout' ? logout() : key === 'shortcuts' ? setHelp(true) : setLanguage(true))}>
              <MenuItem id="language" className={styles.menuItem}>
                {t('profile.language')}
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
      </header>
      <nav className={styles.nav} aria-label={t('shell.navigation')}>
        <ul>
          {AREAS.filter((a) => a.permissions.some(can)).map((a) => (
            <li key={a.path}>
              <NavLink to={a.path} className={({ isActive }) => (isActive ? `${styles.navLink} ${styles.active}` : styles.navLink)}>
                {t(a.key)}
                {a.path === '/work' && work && work.count > 0 ? (
                  <span className={styles.count}>
                    <span aria-hidden="true">{work.more ? `${work.count}+` : work.count}</span>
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
      <main id="content" className={styles.content} tabIndex={-1}>
        <Outlet />
      </main>
    </div>
    </AriaRouter>
  )
}
