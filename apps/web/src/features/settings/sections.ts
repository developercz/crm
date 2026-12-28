// Oddíly nastavení (UX 12). Navigace nastavení i položka Nastavení v hlavní navigaci se řídí tímto seznamem, aby
// se oprávnění nepsala dvakrát. Oddíl se zobrazí s kterýmkoli z oprávnění, authenticated otevře oddíl každému
// přihlášenému (operace z x-authenticated-only). Oddíl modulu vypnutého kill switchem se skryje (ADR-137). Modul se
// uvede jen u oddílu modulu, který vypnout jde. Správce (adminWhenDisabled) oddíl vidí i s vypnutým modulem, aby viděl
// jeho stav. Ostatní oddíly patří nevypnutelným modulům (ADR-151, ADR-155).
export type Section = { path: string; key: string; permission: string | string[] | 'authenticated'; module?: string; adminWhenDisabled?: boolean }

export const SECTIONS: Section[] = [
  { path: 'policies', key: 'settings.policies', permission: 'crm:settings:admin' },
  { path: 'privacy', key: 'settings.privacy', permission: ['crm:privacy:request', 'crm:privacy:approve'] },
  { path: 'reason-codes', key: 'settings.reason_codes', permission: 'crm:settings:admin' },
  { path: 'custom-fields', key: 'settings.custom_fields', permission: 'crm:settings:fields' },
  { path: 'validation-rules', key: 'settings.validation_rules', permission: 'crm:settings:fields' },
  { path: 'page-layouts', key: 'settings.page_layouts', permission: 'crm:settings:fields' },
  { path: 'lead-conversion', key: 'settings.lead_conversion', permission: 'crm:settings:fields' },
  { path: 'pipelines', key: 'settings.pipelines', permission: 'crm:settings:admin' },
  { path: 'discount-rules', key: 'settings.discount_rules', permission: 'crm:settings:admin' },
  { path: 'definitions', key: 'settings.definitions', permission: 'crm:settings:admin' },
  { path: 'roles', key: 'settings.roles', permission: 'crm:settings:admin' },
  { path: 'features', key: 'settings.features', permission: 'crm:settings:admin' },
  // Konfigurace mezi prostředími (ADR-211). Schvalovatel čekajícího importu potřebuje crm:settings:admin.
  { path: 'config', key: 'settings.config', permission: ['crm:settings:config_export', 'crm:settings:config_import', 'crm:settings:admin'], module: 'config' },
  // Integrační klienti a odběry webhooků (ADR-214, ADR-217). S vypnutým modulem integrations se oddíl skryje.
  { path: 'integrations', key: 'settings.integrations', permission: 'crm:integrations:manage', module: 'integrations' },
  { path: 'org', key: 'settings.org', permission: 'crm:settings:admin' },
  { path: 'calendars', key: 'settings.calendars', permission: 'crm:settings:admin' },
  { path: 'import', key: 'settings.import', permission: 'crm:settings:admin', module: 'import' },
  { path: 'mail', key: 'settings.mail', permission: 'crm:settings:admin' },
  { path: 'audit', key: 'settings.audit', permission: 'crm:audit:read' },
  { path: 'languages', key: 'settings.languages', permission: ['crm:settings:admin', 'crm:i18n:translate'] },
  // Kurzy čte každý přihlášený. Oddíl je poslední, aby výchozím oddílem správce, auditora nebo překladatele zůstal jeho vlastní.
  { path: 'exchange-rates', key: 'settings.exchange_rates', permission: 'authenticated', module: 'fx', adminWhenDisabled: true },
]

type Access = { can(permission: string): boolean; moduleEnabled(id: string): boolean }

export function sectionVisible(s: Section, session: Access): boolean {
  const allowed = s.permission === 'authenticated' || [s.permission].flat().some((p) => session.can(p))
  if (!allowed) return false
  if (!s.module || session.moduleEnabled(s.module)) return true
  return !!s.adminWhenDisabled && session.can('crm:settings:admin')
}

export const visibleSections = (session: Access) => SECTIONS.filter((s) => sectionVisible(s, session))
