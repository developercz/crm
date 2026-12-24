import { Navigate, NavLink, Outlet } from 'react-router'
import { useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import styles from './Settings.module.css'

// Nastavení je samostatná oblast s vlastní navigací (UX 12). Sekce se zobrazí jen s oprávněním
// a sekce modulu vypnutého kill switchem se skryje (ADR-137). Modul se uvede u sekce modulu, který vypnout jde,
// dnes u Importu dat. Ostatní sekce patří nevypnutelným modulům (ADR-151, ADR-155).
type Section = { path: string; key: string; permission: string | string[]; module?: string }
const SECTIONS: Section[] = [
  { path: 'policies', key: 'settings.policies', permission: 'crm:settings:admin' },
  { path: 'privacy', key: 'settings.privacy', permission: ['crm:privacy:request', 'crm:privacy:approve'] },
  { path: 'reason-codes', key: 'settings.reason_codes', permission: 'crm:settings:admin' },
  { path: 'pipelines', key: 'settings.pipelines', permission: 'crm:settings:admin' },
  { path: 'discount-rules', key: 'settings.discount_rules', permission: 'crm:settings:admin' },
  { path: 'definitions', key: 'settings.definitions', permission: 'crm:settings:admin' },
  { path: 'roles', key: 'settings.roles', permission: 'crm:settings:admin' },
  { path: 'features', key: 'settings.features', permission: 'crm:settings:admin' },
  { path: 'org', key: 'settings.org', permission: 'crm:settings:admin' },
  { path: 'calendars', key: 'settings.calendars', permission: 'crm:settings:admin' },
  { path: 'import', key: 'settings.import', permission: 'crm:settings:admin', module: 'import' },
  { path: 'mail', key: 'settings.mail', permission: 'crm:settings:admin' },
  { path: 'audit', key: 'settings.audit', permission: 'crm:audit:read' },
  { path: 'languages', key: 'settings.languages', permission: ['crm:settings:admin', 'crm:i18n:translate'] },
]

// Výchozí sekce je první, ke které má uživatel oprávnění. Správce soukromí nemusí mít crm:settings:admin.
const visible = (s: Section, session: { can(p: string): boolean; moduleEnabled(id: string): boolean }) => [s.permission].flat().some(session.can) && (!s.module || session.moduleEnabled(s.module))

export function SettingsIndex() {
  const session = useSession()
  const first = SECTIONS.find((s) => visible(s, session))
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
          {SECTIONS.filter((s) => visible(s, session)).map((s) => (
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
