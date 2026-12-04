import { Navigate, NavLink, Outlet } from 'react-router'
import { useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import styles from './Settings.module.css'

// Nastavení je samostatná oblast s vlastní navigací (UX 12). Sekce se zobrazí jen s oprávněním.
const SECTIONS = [
  { path: 'policies', key: 'settings.policies', permission: 'crm:settings:admin' },
  { path: 'privacy', key: 'settings.privacy', permission: ['crm:privacy:request', 'crm:privacy:approve'] },
  { path: 'reason-codes', key: 'settings.reason_codes', permission: 'crm:settings:admin' },
  { path: 'pipelines', key: 'settings.pipelines', permission: 'crm:settings:admin' },
  { path: 'discount-rules', key: 'settings.discount_rules', permission: 'crm:settings:admin' },
  { path: 'definitions', key: 'settings.definitions', permission: 'crm:settings:admin' },
  { path: 'roles', key: 'settings.roles', permission: 'crm:settings:admin' },
  { path: 'org', key: 'settings.org', permission: 'crm:settings:admin' },
  { path: 'mail', key: 'settings.mail', permission: 'crm:settings:admin' },
  { path: 'audit', key: 'settings.audit', permission: 'crm:audit:read' },
  { path: 'languages', key: 'settings.languages', permission: ['crm:settings:admin', 'crm:i18n:translate'] },
]

// Výchozí sekce je první, ke které má uživatel oprávnění. Správce soukromí nemusí mít crm:settings:admin.
export function SettingsIndex() {
  const { can } = useSession()
  const first = SECTIONS.find((s) => [s.permission].flat().some(can))
  return <Navigate to={first ? `/settings/${first.path}` : '/'} replace />
}

export function SettingsLayout() {
  const t = useT()
  const { can } = useSession()
  return (
    <div className={styles.layout}>
      <nav aria-label={t('settings.navigation')} className={styles.nav}>
        <h1 className={styles.navTitle}>{t('nav.settings')}</h1>
        <ul>
          {SECTIONS.filter((s) => [s.permission].flat().some(can)).map((s) => (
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
