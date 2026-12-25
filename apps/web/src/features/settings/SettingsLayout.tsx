import { Navigate, NavLink, Outlet } from 'react-router'
import { useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { visibleSections } from './sections'
import styles from './Settings.module.css'

// Nastavení je samostatná oblast s vlastní navigací (UX 12). Oddíly a jejich oprávnění jsou v sections.ts.

// Výchozí oddíl je první, ke kterému má uživatel oprávnění. Správce soukromí nemusí mít crm:settings:admin.
export function SettingsIndex() {
  const session = useSession()
  const first = visibleSections(session)[0]
  return <Navigate to={first ? `/settings/${first.path}` : '/'} replace />
}

export function SettingsLayout() {
  const t = useT()
  const session = useSession()
  return (
    <div className={styles.layout}>
      <nav aria-label={t('settings.navigation')} className={styles.nav}>
        <h1 className={styles.navTitle}>{t('nav.settings')}</h1>
        <ul>
          {visibleSections(session).map((s) => (
            <li key={s.path}>
              <NavLink to={`/settings/${s.path}`} className={({ isActive }) => (isActive ? `${styles.link} ${styles.active}` : styles.link)}>
                {t(s.key)}
              </NavLink>
            </li>
          ))}
        </ul>
      </nav>
      <div className={styles.content}>
        <Outlet />
      </div>
    </div>
  )
}
