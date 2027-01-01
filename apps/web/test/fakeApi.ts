import type { Account, CurrencyConversion, Activity, Attachment, Contact, CustomValues, DedupeCandidate, DedupeDecision, FeatureFlag, LegalEntity, Locale, MailVisibilitySetting, Notification, RecordLink, SavedView, DiscountRule, ErasureRequest, OrgAssignment, Team, TeamWrite, RolePermissionChange, RolePermissions, Task, Deal, DealHistoryEntry, Lead, Pipeline, ProcessDefinition, ProcessDefinitionWrite, ProcessHistoryEntry, ProcessInstance, User } from '../src/api/types'

import { ApiError, type Api, type Query } from '../src/api/client'
import { MESSAGES, apiProblem, forbidden } from './problem'
// Definice právní kontroly prostředí pilotu bez fáze podpisu (ADR-144, docs/provoz/docusign-pilot.md). Ukázka nemá konektor
// DocuSign, a API by proto právní kontrolu podle definice s fází signature nespustilo (startProcess, 409).
import legalPilot from '../../../docs/provoz/definice/pravni-kontrola-pilot.json'
import presalesPilot from '../../../docs/provoz/definice/predprodej-pilot.json'
import { PERMISSIONS, POLICIES } from '../src/api/catalog'
import { fakeImport, NOT_HANDLED } from './fakeImport'
import { CZ_CALENDAR, fakeCalendars } from './fakeCalendars'
import { fakeFx } from './fakeFx'
import { fakeReports, type ReportRecord } from './fakeReports'
import { zonedInput } from '@crm/i18n-runtime'
import { fakeCustomFieldSeed, fakeCustomFields, fakeManagedFieldSeed } from './fakeCustomFields'
import { fakeLayouts } from './fakeLayouts'
import { fakeConfig } from './fakeConfig'
import { fakeIntegrations, MARKETING_CLIENT_ID } from './fakeIntegrations'

export { MESSAGES }

const ME = '00000000-0000-4000-8000-000000000001'
const OTHER = '00000000-0000-4000-8000-000000000002'
// Vedoucí obchodu, vlastní obchod Licence. Jana je její nadřízená, proto u Licence schvaluje slevu a řeší podprocesy,
// aniž by byla vlastnicí obchodu nebo žadatelkou (ADR-76, ADR-86, ADR-97).
const LEAD_MANAGER = '00000000-0000-4000-8000-000000000003'
// Výchozí právní subjekt jako po migraci jádra. Ukázka má jediný subjekt, takže web subjekt nikde nezobrazuje (ADR-176).
const LEGAL_ENTITY = 'e0000000-0000-4000-8000-000000000001'
// Posuzovatelka smluv s rolí legal, členka fronty právní kontroly (ADR-174). Žádný záznam nevlastní.
const LEGAL = '00000000-0000-4000-8000-000000000004'

export type Call = { method: string; path: string; query?: Query; body?: unknown; opts?: unknown }

// API v paměti pro testy obrazovek. Odpovídá tvarem kontraktu, chyby jsou problem+json jako z API.
// disabledModules vypne moduly kill switchem, marginRules zapne funkci pravidel podle marže a costPrices řekne,
// že nákupní ceny dodává zapnutý modul (ADR-137, ADR-155).
// accountCount určuje počet firem, výchozích 60 je potřeba pro stránkování. Testy, které stránkování nepotřebují,
// mohou vzít méně firem, protože každá změna výběru překresluje všechny řádky tabulky.
// Krátký tón ve formátu WAV (PCM 8 kHz, 16 bit, mono) jako obsah ukázkové hlasové poznámky.
function toneWav(seconds = 1, hz = 440): Blob {
  const rate = 8000
  const samples = rate * seconds
  const buf = new DataView(new ArrayBuffer(44 + samples * 2))
  const text = (at: number, s: string) => [...s].forEach((c, i) => buf.setUint8(at + i, c.charCodeAt(0)))
  text(0, 'RIFF')
  buf.setUint32(4, 36 + samples * 2, true)
  text(8, 'WAVEfmt ')
  buf.setUint32(16, 16, true)
  buf.setUint16(20, 1, true)
  buf.setUint16(22, 1, true)
  buf.setUint32(24, rate, true)
  buf.setUint32(28, rate * 2, true)
  buf.setUint16(32, 2, true)
  buf.setUint16(34, 16, true)
  text(36, 'data')
  buf.setUint32(40, samples * 2, true)
  for (let i = 0; i < samples; i++) buf.setInt16(44 + i * 2, Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * 8000), true)
  return new Blob([buf.buffer], { type: 'audio/wav' })
}
const VOICE_SAMPLE = toneWav()

// as: 'legal' přihlásí místo Jany posuzovatelku Lucii s rolí legal a oprávněními role podle katalogu kontraktu.
// U ní ukázka hlídá rozsah vlastních záznamů jako API: seznam obchodů je prázdný a obchod i posuzovanou smlouvu
// vidí jen přes výjimku člena fronty po dobu kontroly (ADR-99, ADR-174). Ostatní testy rozsah dat nepotřebují.
export function fakeApi(opts: { permissions?: string[]; slowUsers?: boolean; disabledModules?: string[]; marginRules?: boolean; costPrices?: boolean; accountCount?: number; notifications?: Notification[]; blobDownloads?: boolean; as?: 'legal'; currencyDeals?: boolean; allowedCurrencies?: string[]; foreignAccount?: boolean; inactiveUsers?: string[] } = {}) {
  const calls: Call[] = []
  const legal = opts.as === 'legal'
  // Přihlášený uživatel. Data ukázky vlastní a řeší Jana (ME), posuzovatelka Lucie nic nevlastní.
  const SELF = legal ? LEGAL : ME
  const jana: User = { id: ME, display_name: 'Jana Nováková', roles: ['sales'] }
  const lucie: User = { id: LEGAL, display_name: 'Lucie Právníková', roles: ['legal'] }
  const user: User = {
    ...(legal ? lucie : jana),
    permissions: opts.permissions ?? (legal ? PERMISSIONS.filter((p) => p.roles.includes('legal')).map((p) => p.name) : ['crm:accounts:read', 'crm:accounts:write', 'crm:contacts:read', 'crm:deals:read', 'crm:users:read']),
    locale: null,
    effective_locale: 'cs-CZ',
    // Efektivní pásmo jako v API (ADR-180): vlastní volba, jinak pásmo výchozího právního subjektu.
    time_zone: null,
    effective_time_zone: 'Europe/Prague',
  }
  // Fronta role legal má držitelku, podproces právní kontroly proto nezůstane bez řešitele (roleQueueAvailable).
  const users: User[] = [user, ...(legal ? [jana] : []), { id: OTHER, display_name: 'Petr Svoboda', roles: ['sales'] }, { id: LEAD_MANAGER, display_name: 'Marie Horáková', roles: ['manager'] }, ...(legal ? [] : [lucie])]
  // Kontakty, obchody a leady odkazují na firmy 0 až 7, méně firem by vytvořilo neplatná data.
  if ((opts.accountCount ?? 60) < 8) throw new Error('fakeApi: accountCount musí být aspoň 8')
  // foreignAccount: Firmu 06 vlastní Petr, obchod Rozšíření úložiště u ní ale Jana. Ukázka rozsahu dat odkazované entity
  // ve filtru reportu přes odkaz (ADR-187): Jana obchod vidí, firmu ne, takže filtr přes firmu ho nikdy nevrátí.
  const accounts: Account[] = Array.from({ length: opts.accountCount ?? 60 }, (_, i) => ({ id: `10000000-0000-4000-8000-${String(i).padStart(12, '0')}`, name: `Firma ${String(i).padStart(2, '0')}`, ico: i === 0 ? '12345678' : null, erp_id: null, dic: null, legal_entity_id: LEGAL_ENTITY, owner_id: opts.foreignAccount && i === 6 ? OTHER : ME, status: 'active', version: 1 }))
  const contacts: Contact[] = [
    { id: '20000000-0000-4000-8000-000000000001', account_id: accounts[0]!.id, account_name: 'Firma 00', legal_entity_id: LEGAL_ENTITY, first_name: 'Eva', last_name: 'Malá', email: 'eva@firma.cz', phone: null, owner_id: ME, master_source: 'crm', status: 'active', erasure_pending: false, anonymized_at: null, version: 1 },
    { id: '20000000-0000-4000-8000-000000000002', account_id: null, legal_entity_id: LEGAL_ENTITY, first_name: 'Karel', last_name: 'Zámek', email: null, phone: '+420777000111', owner_id: ME, master_source: 'eshop', status: 'active', erasure_pending: true, anonymized_at: null, version: 1 },
    { id: '20000000-0000-4000-8000-000000000003', account_id: null, legal_entity_id: LEGAL_ENTITY, first_name: 'Eva', last_name: 'Malová', email: 'eva.mala@firma.cz', phone: null, owner_id: ME, master_source: 'eshop', status: 'active', erasure_pending: false, anonymized_at: null, version: 1 },
  ]
  const legalEntities: LegalEntity[] = [
    { id: LEGAL_ENTITY, name: 'Výchozí právní subjekt', country: 'CZ', currency: 'CZK', default_locale: 'cs-CZ', time_zone: 'Europe/Prague', calendar_id: CZ_CALENDAR, is_default: true, status: 'active', version: 1, created_at: '2026-12-23T00:00:00Z', updated_at: '2026-12-23T00:00:00Z' },
  ]
  const S = (n: number) => `40000000-0000-4000-8000-00000000000${n}`
  const pipeline: Pipeline = {
    id: '50000000-0000-4000-8000-000000000001',
    name: 'Prodej',
    changed_by: OTHER,
    changed_at: '2026-11-20T10:00:00Z',
    version: 1,
    stages: [
      { id: S(1), name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10, gates: [] },
      { id: S(2), name: 'Nabídka', probability: 0.4, forecast_category: 'best_case', order: 20, gates: [{ process_type: 'discount_approval', required_outcome: 'approved' }] },
      { id: S(3), name: 'Jednání', probability: 0.7, forecast_category: 'commit', order: 30, gates: [] },
      { id: S(4), name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 40, is_won: true },
      { id: S(5), name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 50, is_lost: true },
    ],
  }
  const projects: Pipeline = {
    id: '50000000-0000-4000-8000-000000000002',
    name: 'Projekty',
    version: 1,
    stages: [
      { id: '41000000-0000-4000-8000-000000000001', name: 'Poptávka', probability: 0.2, forecast_category: 'pipeline', order: 10, gates: [] },
      { id: '41000000-0000-4000-8000-000000000002', name: 'Analýza', probability: 0.3, forecast_category: 'pipeline', order: 20, gates: [] },
      { id: '41000000-0000-4000-8000-000000000003', name: 'Návrh řešení', probability: 0.5, forecast_category: 'best_case', order: 30, gates: [{ process_type: 'presales', required_outcome: 'completed' }] },
      { id: '41000000-0000-4000-8000-000000000004', name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 40, is_won: true },
      { id: '41000000-0000-4000-8000-000000000005', name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 50, is_lost: true },
    ],
  }
  const pipelines: Pipeline[] = [pipeline, projects]
  const deal = (id: string, name: string, extra: Partial<Deal> = {}): Deal => ({
    id, name, account_id: accounts[0]!.id, account_name: 'Firma 00', legal_entity_id: LEGAL_ENTITY, pipeline_id: pipeline.id, stage_id: S(1), status: 'open',
    amount: { amount: '125000.00', currency: 'CZK' }, probability: 0.1, forecast_category: 'pipeline', expected_close_date: '2026-12-15',
    owner_id: ME, on_hold: false, on_hold_until: null, closed_at: null, actual_amount: null, loss_reason_code: null, loss_note: null,
    list_amount: null, discount_percent: null, version: 1, ...extra,
  })
  const deals: Deal[] = [
    // Licence má ceníkovou cenu a slevu 10 %, proto potřebuje schválení slevy na úrovni 1 (ADR-64). Běží jako podproces P(2) se shodným
    // snapshotem. Vlastní ji Marie Horáková, aby Jana mohla u jejích podprocesů jednat jako schvalovatelka a řešitelka (ADR-76, ADR-97).
    deal('30000000-0000-4000-8000-000000000001', 'Licence', { primary_contact_id: '20000000-0000-4000-8000-000000000001', list_amount: { amount: '138888.89', currency: 'CZK' }, discount_percent: 10, owner_id: LEAD_MANAGER }),
    deal('30000000-0000-4000-8000-000000000002', 'Servis', { stage_id: S(4), status: 'won', amount: { amount: '40000.00', currency: 'CZK' }, expected_close_date: '2026-11-30', closed_at: '2026-11-30', actual_amount: { amount: '40000.00', currency: 'CZK' }, forecast_category: 'closed', probability: 1 }),
    deal('30000000-0000-4000-8000-000000000003', 'Školení obchodníků', { account_id: accounts[5]!.id, account_name: 'Firma 05', stage_id: S(2), amount: { amount: '48000.00', currency: 'CZK' }, expected_close_date: '2027-01-20', owner_id: OTHER }),
    deal('30000000-0000-4000-8000-000000000004', 'Rozšíření úložiště', { account_id: accounts[6]!.id, account_name: 'Firma 06', stage_id: S(3), amount: { amount: '9800.00', currency: 'EUR' }, expected_close_date: '2027-02-10' }),
    deal('30000000-0000-4000-8000-000000000005', 'Servisní smlouva 2027', { account_id: accounts[7]!.id, account_name: 'Firma 07', stage_id: S(3), amount: { amount: '210000.00', currency: 'CZK' }, expected_close_date: '2027-01-31', on_hold: true, on_hold_until: '2027-01-15' }),
  ]
  // Obchody v dalších měnách politiky allowed_currencies pro ukázku (ADR-181). Testy obrazovek počítají s kratším seznamem.
  if (opts.currencyDeals) {
    deals.push(
      deal('30000000-0000-4000-8000-000000000006', 'Distribuce Polsko', { account_id: accounts[1]!.id, account_name: 'Firma 01', amount: { amount: '85000.00', currency: 'PLN' }, expected_close_date: '2027-03-31' }),
      deal('30000000-0000-4000-8000-000000000007', 'Podpora pobočky v Londýně', { account_id: accounts[2]!.id, account_name: 'Firma 02', stage_id: S(3), amount: { amount: '12500.00', currency: 'GBP' }, probability: 0.7, forecast_category: 'commit', expected_close_date: '2027-02-28' }),
      deal('30000000-0000-4000-8000-000000000008', 'Podpora v USA', { account_id: accounts[3]!.id, account_name: 'Firma 03', stage_id: S(4), status: 'won', amount: { amount: '64000.00', currency: 'USD' }, closed_at: '2026-12-10', actual_amount: { amount: '64000.00', currency: 'USD' }, forecast_category: 'closed', probability: 1, expected_close_date: '2026-12-10' }),
    )
  }
  const history = new Map<string, DealHistoryEntry[]>()
  const L = (n: number) => `60000000-0000-4000-8000-00000000000${n}`
  const lead = (id: string, extra: Partial<Lead>): Lead => ({
    id, first_name: 'Jan', last_name: 'Nový', company_name: 'Delta s.r.o.', email: 'jan@delta.cz', phone: null, source: 'web', status: 'new', legal_entity_id: LEGAL_ENTITY, owner_id: ME,
    first_response_due_at: '2026-01-01T09:00:00Z', erasure_pending: false, anonymized_at: null, merged_into_id: null, disqualification_reason_code: null,
    disqualification_note: null, converted_account_id: null, converted_contact_id: null, converted_deal_id: null, version: 1, ...extra,
  })
  const leads: Lead[] = [
    lead(L(1), {}),
    lead(L(2), { first_name: 'Petra', last_name: 'Kvalitní', company_name: 'Omega a.s.', status: 'qualified', first_response_due_at: '2099-01-01T09:00:00Z' }),
    lead(L(3), { first_name: 'Ota', last_name: 'Odmítnutý', status: 'disqualified', disqualification_reason_code: 'lost' }),
    lead(L(4), { first_name: 'Rudolf', last_name: 'Převedený', company_name: 'Firma 00', status: 'converted', converted_account_id: accounts[0]!.id }),
  ]
  const OPEN = ['new', 'contacted', 'qualified']
  const P = (n: number) => `70000000-0000-4000-8000-00000000001${n}`
  const D = (n: number) => `71000000-0000-4000-8000-00000000000${n}`
  const definitions: ProcessDefinition[] = [
    // Role řešitelů podle pilotní definice předprodeje, posuzovatelka smluv řešitelkou předprodeje být nesmí (ADR-175).
    { id: D(1), type: 'presales', name: 'Předprodej', attachable_to: ['lead', 'deal'], resolver_roles: (presalesPilot as ProcessDefinitionWrite).resolver_roles, version: 1, stages: [
      { id: D(1) + 'a', name: 'Analýza', order: 10, completion: 'manual', can_reject: true, terminal_outcome: 'none' },
      { id: D(1) + 'b', name: 'Návrh', order: 20, completion: 'manual', can_reject: false, terminal_outcome: 'none' },
      { id: D(1) + 'c', name: 'Dokončeno', order: 30, completion: 'manual', can_reject: false, terminal_outcome: 'completed' },
    ] },
    { id: D(2), type: 'discount_approval', name: 'Schválení slevy', attachable_to: ['deal'], resolver_roles: [], version: 1, stages: [
      { id: D(2) + 'a', name: 'Schvalování', order: 10, completion: 'manual', can_reject: false, terminal_outcome: 'none' },
      { id: D(2) + 'b', name: 'Schváleno', order: 20, completion: 'manual', can_reject: false, terminal_outcome: 'approved' },
    ] },
    // Fáze Posouzení i Podpis mimo CRM mají frontu role legal přímo v pilotní definici (docs/provoz/docusign-pilot.md),
    // ukázka ji bere beze změny.
    { id: D(3), type: 'legal_review', ...(legalPilot as ProcessDefinitionWrite), version: 1, stages: (legalPilot as ProcessDefinitionWrite).stages.map((st, i) => ({ ...st, id: D(3) + 'abc'[i], completion: st.completion ?? 'manual', can_reject: st.can_reject ?? false, terminal_outcome: st.terminal_outcome ?? 'none' })) },
  ]
  const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString()
  const proc = (id: string, def: ProcessDefinition, extra: Partial<ProcessInstance>): ProcessInstance => ({
    id, definition_id: def.id, definition_version: 1, type: def.type, parent_type: 'deal', parent_id: '30000000-0000-4000-8000-000000000001', parent_name: 'Licence',
    stage_id: def.stages[0]!.id, stage_name: def.stages[0]!.name, status: 'active', assignee_id: ME, assignee_role: null, unassigned: false, due_at: inHours(-2),
    requested_by: OTHER, started_at: '2026-12-01T08:00:00Z', access: 'scope', version: 1, ...extra,
  })
  const processes: ProcessInstance[] = [
    proc(P(1), definitions[0]!, {}),
    // Sleva 10 % splní jen pravidlo úrovně 1. Úroveň schvaluje nadřízená vlastnice obchodu, žádost podal Petr (ADR-76).
    proc(P(2), definitions[1]!, {
      due_at: inHours(30),
      approval: { required_level: 1, snapshot: { amount: { amount: '125000.00', currency: 'CZK' }, list_amount: { amount: '138888.89', currency: 'CZK' }, discount_percent: 10 }, steps: [
        { level: 1, decision: 'pending', approver_id: ME, assignment_cause: 'rule' },
      ] },
    }),
    proc(P(3), definitions[2]!, { assignee_id: null, assignee_role: 'legal', due_at: inHours(5), subject_attachment_id: '80000000-0000-4000-8000-000000000001' }),
    proc(P(4), definitions[0]!, { assignee_id: null, unassigned: true, parent_name: 'Servis', parent_id: '30000000-0000-4000-8000-000000000002', due_at: null }),
  ]
  const processHistory = new Map<string, ProcessHistoryEntry[]>()
  // Nová částka jen v měně politiky allowed_currencies jako v API (ADR-181). Hodnota shodná s uloženou novou není.
  const allowedCurrencies = () => (policies.values.allowed_currencies as string[] | undefined) ?? []
  const requireCurrency = (field: string, currency: string) => {
    if (!allowedCurrencies().includes(currency)) throw apiProblem(422, 'validation', undefined, [{ field, key: 'api.deals.mena_neni_povolena', params: { currency, allowed: allowedCurrencies() } }])
  }
  const policies = {
    // Ukázka nastaví měny obchodu explicitně, výchozí politika má jen CZK a EUR (ADR-181).
    values: { ...Object.fromEntries(POLICIES.map((p) => [p.key, p.default])), company_timezone: 'Europe/Prague', ...(opts.allowedCurrencies ? { allowed_currencies: [...opts.allowedCurrencies] } : {}) } as Record<string, unknown>,
    defaults: Object.fromEntries(POLICIES.map((p) => [p.key, p.default])),
    changed_by: OTHER as string | null,
    changed_at: '2026-11-20T08:00:00Z' as string | null,
    version: 3,
  }
  // Moduly registru API a moduly, které vypnout nejde (ADR-137, ADR-151).
  const LOCKED = ['platform', 'audit', 'access', 'settings', 'privacy', 'org', 'i18n', 'inbound', 'core', 'deals', 'leads', 'processes', 'dedupe']
  // Závislosti modulů podle registru API, dependsOn i implementace portů (ADR-155).
  const REQUIRES: Record<string, string[]> = {
    access: ['platform', 'processes'],
    config: ['platform'],
    activities: ['core', 'deals', 'leads', 'org', 'platform', 'settings'],
    attachments: ['activities', 'core', 'deals', 'leads', 'platform', 'processes'],
    audit: ['platform'],
    core: ['org', 'platform'],
    deals: ['core', 'leads', 'org', 'platform', 'processes', 'settings'],
    dedupe: ['core', 'leads', 'platform'],
    fx: ['core', 'platform'],
    i18n: ['platform'],
    import: ['activities', 'core', 'deals', 'dedupe', 'leads', 'platform', 'settings', 'tasks'],
    inbound: ['platform'],
    integrations: ['core', 'platform'],
    leads: ['core', 'deals', 'dedupe', 'org', 'platform', 'processes', 'settings'],
    notifications: ['deals', 'platform', 'processes'],
    org: ['i18n', 'platform'],
    platform: ['inbound', 'org', 'settings'],
    privacy: ['core', 'dedupe', 'leads', 'platform'],
    processes: ['deals', 'leads', 'org', 'platform', 'settings'],
    reports: ['core', 'deals', 'leads', 'org', 'platform', 'settings'],
    search: ['core', 'deals', 'leads', 'platform'],
    settings: ['i18n', 'org', 'platform'],
    tasks: ['core', 'deals', 'leads', 'platform'],
    views: ['org', 'platform', 'settings'],
    webhooks: ['integrations', 'org', 'platform'],
  }
  const MODULES = Object.keys(REQUIRES).sort()
  const features: FeatureFlag[] = [
    ...MODULES.map((id) => ({
      key: `module.${id}`,
      kind: 'module' as const,
      module_id: id,
      enabled: !(opts.disabledModules ?? []).includes(id),
      default_enabled: true,
      locked: LOCKED.includes(id),
      depends_on: REQUIRES[id]!,
      dependents: MODULES.filter((m) => REQUIRES[m]!.includes(id)),
      requires_capability: null,
      capability_available: true,
      changed_by: null,
      changed_at: null,
      version: 0,
    })),
    // Nákupní ceny z ERP zatím nedodává žádný modul, volba costPrices to v testech změní (ADR-155).
    { key: 'feature.margin_rules', kind: 'feature', module_id: 'processes', enabled: opts.marginRules ?? false, default_enabled: false, locked: false, depends_on: [], dependents: [], requires_capability: 'product_cost_prices', capability_available: opts.costPrices ?? false, changed_by: null, changed_at: null, version: 0 },
  ]
  for (const f of features) if (!f.enabled && f.kind === 'module') Object.assign(f, { changed_by: OTHER, changed_at: '2026-12-02T08:00:00Z', version: 1 })
  const roleNames = ['admin', 'manager', 'sales', 'service', 'readonly', 'bi', 'legal'] as const
  const roles: RolePermissions[] = roleNames.map((role) => ({ role, permissions: PERMISSIONS.filter((p) => p.roles.includes(role)).map((p) => p.name), is_default: true, pending_change_id: null, version: 1 }))
  const roleChanges: RolePermissionChange[] = [
    { id: '92000000-0000-4000-8000-000000000001', role: 'manager', added: ['crm:audit:read'], removed: [], reason: 'Kontrola týmu', status: 'pending', requested_by: OTHER, requested_at: '2026-12-02T08:00:00Z', version: 1 },
  ]
  const discountRules: DiscountRule[] = [
    { id: '93000000-0000-4000-8000-000000000001', level: 1, combine: 'any', min_discount_percent: 5, min_discount_amounts: null, max_margin_percent: null, margin_condition_hidden: false, approver: { kind: 'manager_level', manager_level: 1 }, sla_hours: 24, active: true, version: 1 },
    { id: '93000000-0000-4000-8000-000000000002', level: 2, combine: 'any', min_discount_percent: 15, min_discount_amounts: [{ amount: '50000.00', currency: 'CZK' }, { amount: '2000.00', currency: 'EUR' }, { amount: '8500.00', currency: 'PLN' }, { amount: '1700.00', currency: 'GBP' }, { amount: '2200.00', currency: 'USD' }], margin_condition_hidden: true, approver: { kind: 'role', role: 'admin' }, sla_hours: null, active: true, version: 1 },
  ]
  const teams: Team[] = [
    { id: '94000000-0000-4000-8000-000000000001', name: 'Prodej Praha', status: 'active', version: 1 },
    { id: '94000000-0000-4000-8000-000000000002', name: 'Prodej Brno', status: 'archived', version: 2 },
  ]
  const assignments: OrgAssignment[] = [
    { id: '95000000-0000-4000-8000-000000000001', user_id: ME, manager_id: OTHER, team_id: teams[0]!.id, valid_from: '2026-01-01', valid_to: null, reason: null, version: 1 },
    { id: '95000000-0000-4000-8000-000000000002', user_id: ME, manager_id: null, team_id: null, valid_from: '2025-06-01', valid_to: '2025-12-31', reason: 'nástup', version: 1 },
    { id: '95000000-0000-4000-8000-000000000003', user_id: LEAD_MANAGER, manager_id: ME, team_id: teams[0]!.id, valid_from: '2026-01-01', valid_to: null, reason: null, version: 1 },
  ]
  // Tým přihlášeného k dnešku jako team_id v /v1/users/me (ADR-58). Report týmu sdílí manažer se svým týmem (ADR-184).
  Object.assign(user, { team_id: assignments.find((a) => a.user_id === SELF && !a.valid_to)?.team_id ?? null })
  // Import dat (ADR-143): mapuje na otevřené fáze pipeline Prodej, Nabídka má bránu (ADR-147).
  const imports = fakeImport({ me: ME, other: OTHER, stages: { open: S(1), gated: S(2) }, fields: () => customFields.fields })
  const calendars = fakeCalendars(OTHER, ME)
  // Kurzy ČNB (ADR-177). Vypnutý konektor vrací 503 module-disabled jako API.
  const fx = fakeFx({ me: SELF, other: OTHER, can: (p) => user.permissions!.includes(p), enabled: () => features.find((f) => f.key === 'module.fx')?.enabled !== false, groupCurrency: () => String(policies.values.group_currency ?? 'CZK'), czCalendar: () => calendars.current(CZ_CALENDAR)! })
  const C1 = '20000000-0000-4000-8000-000000000001'
  const C3 = '20000000-0000-4000-8000-000000000003'
  const erasures: ErasureRequest[] = [
    {
      id: '96000000-0000-4000-8000-000000000001', subject_type: 'contact', subject_id: C1, status: 'requested', reason_code: 'subject_request', ticket_ref: 'GDPR-17',
      requested_by: OTHER, requested_at: '2026-12-01T10:00:00Z', due_at: '2026-12-08T10:00:00Z',
      included_records: [{ record_type: 'contact', record_id: C1, inclusion: 'subject' }, { record_type: 'lead', record_id: '60000000-0000-4000-8000-000000000001', inclusion: 'converted_from' }],
      modules: [], version: 1,
    },
    {
      id: '96000000-0000-4000-8000-000000000002', subject_type: 'lead', subject_id: '60000000-0000-4000-8000-000000000003', status: 'failed', reason_code: 'consent_withdrawn',
      requested_by: ME, requested_at: '2026-11-20T10:00:00Z', included_records: [{ record_type: 'lead', record_id: '60000000-0000-4000-8000-000000000003', inclusion: 'subject' }],
      modules: [{ module_id: 'dedupe', phase: 1, status: 'completed', counts: { candidates: 2 } }, { module_id: 'activities', phase: 2, status: 'failed', error_code: 'timeout' }], version: 3,
      participants: [{ client_id: MARKETING_CLIENT_ID, client_name: 'Marketing', client_status: 'active', status: 'pending', due_at: null, overdue: false, confirmed_at: null, counts: {}, suspended_by: [], suspended_by_unknown: false, waiver: null }],
    },
    // Dokončený výmaz, jehož potvrzení v Marketingu chybí po lhůtě (ADR-233).
    {
      id: '96000000-0000-4000-8000-000000000003', subject_type: 'contact', subject_id: '20000000-0000-4000-8000-000000000003', status: 'completed', reason_code: 'subject_request', ticket_ref: 'GDPR-21',
      requested_by: OTHER, requested_at: '2026-11-10T10:00:00Z', completed_at: '2026-11-12T10:00:00Z',
      included_records: [{ record_type: 'contact', record_id: '20000000-0000-4000-8000-000000000003', inclusion: 'subject' }],
      modules: [{ module_id: 'core', phase: 3, status: 'completed', counts: { contacts: 1 } }], version: 4,
      participants: [
        { client_id: MARKETING_CLIENT_ID, client_name: 'Marketing', client_status: 'active', status: 'due', due_at: '2026-11-15T10:00:00Z', overdue: true, confirmed_at: null, counts: {}, suspended_by: [], suspended_by_unknown: false, waiver: null },
        { client_id: '1a7e0000-0000-4000-8000-0000000000bb', client_name: 'E-shop', client_status: 'active', status: 'confirmed', due_at: '2026-11-15T10:00:00Z', overdue: false, confirmed_at: '2026-11-12T11:00:00Z', counts: { customers: 1, orders: 3 }, suspended_by: [], suspended_by_unknown: false, waiver: null },
        // Vyřazený klient, jehož potvrzení jde prominout (ADR-250).
        { client_id: '1a7e0000-0000-4000-8000-0000000000cc', client_name: 'Archivní pokladna', client_status: 'suspended', status: 'due', due_at: '2026-11-15T10:00:00Z', overdue: true, confirmed_at: null, counts: {}, suspended_by: [OTHER], suspended_by_unknown: false, waiver: null },
        // Klient, kterého pozastavil přihlášený uživatel, takže potvrzení prominout nesmí (ADR-257).
        { client_id: '1a7e0000-0000-4000-8000-0000000000dd', client_name: 'Starý web', client_status: 'suspended', status: 'due', due_at: '2026-11-15T10:00:00Z', overdue: true, confirmed_at: null, counts: {}, suspended_by: [SELF], suspended_by_unknown: false, waiver: null },
        // Pozastavení bez záznamu, kdo ho provedl, prominout nesmí nikdo (ADR-257).
        { client_id: '1a7e0000-0000-4000-8000-0000000000ee', client_name: 'Pobočkový systém', client_status: 'suspended', status: 'due', due_at: '2026-11-15T10:00:00Z', overdue: true, confirmed_at: null, counts: {}, suspended_by: [], suspended_by_unknown: true, waiver: null },
      ],
    },
  ]
  const dedupe: DedupeCandidate[] = [
    { id: 1, entity_type: 'contact', incoming: { first_name: 'Eva', last_name: 'Malá', email: 'eva.mala@firma.cz' }, record_id: C3, candidate_id: C1, score: 0.92, status: 'open', version: 1 },
    { id: 2, entity_type: 'account', incoming: { name: 'Firma 01 s.r.o.' }, record_id: null, candidate_id: '10000000-0000-4000-8000-000000000001', score: 0.81, status: 'open', version: 1 },
  ]
  const locales: Locale[] = [
    { id: '98000000-0000-4000-8000-000000000001', code: 'cs-CZ', name: 'Čeština', enabled: true, fallback: null, coverage: 1, version: 1 },
    { id: '98000000-0000-4000-8000-000000000002', code: 'en', name: 'English', enabled: false, fallback: 'cs-CZ', coverage: 0.01, version: 2 },
  ]
  const mailSettings: MailVisibilitySetting[] = [{ scope_type: 'company', scope_id: null, manager_metadata_visible: false, changed_by: OTHER, changed_at: '2026-11-01T09:00:00Z', version: 1 }]
  const notifications: Notification[] = [
    { id: '99000000-0000-4000-8000-000000000001', kind: 'approval_assigned', entity_type: 'process', entity_id: P(2), details: { process_type: 'discount_approval', level: 1 }, created_at: '2026-12-04T08:00:00Z', read_at: null },
    // Zneplatnění schválení dostává vlastník obchodu, proto jde o obchod Jany.
    { id: '99000000-0000-4000-8000-000000000002', kind: 'approval_invalidated', entity_type: 'deal', entity_id: '30000000-0000-4000-8000-000000000004', details: { cause: 'amount_changed' }, created_at: '2026-12-03T08:00:00Z', read_at: '2026-12-03T09:00:00Z' },
    // Chybějící potvrzení výmazu po lhůtě pro adminy (ADR-251).
    { id: '99000000-0000-4000-8000-000000000003', kind: 'erasure_confirmation_overdue', entity_type: 'erasure_request', entity_id: '96000000-0000-4000-8000-000000000003', details: { client_id: '1a7e0000-0000-4000-8000-0000000000cc', due_at: '2026-11-15T10:00:00Z' }, created_at: '2026-11-15T10:05:00Z', read_at: '2026-11-15T12:00:00Z' },
    ...structuredClone(opts.notifications ?? []),
  ]
  const links: RecordLink[] = [{ id: '97000000-0000-4000-8000-000000000001', entity_type: 'contact', record_ids: [C1, C3], source: 'dedupe', status: 'active', created_at: '2026-11-01T00:00:00Z', version: 1 }]
  const views: SavedView[] = [
    { id: '97000000-0000-4000-8000-000000000001', entity_type: 'deal', name: 'Velké obchody týmu', visibility: 'team', team_id: '94000000-0000-4000-8000-000000000001', filters: { status: 'open', pipeline_id: '50000000-0000-4000-8000-000000000001' }, columns: [], created_by: OTHER, status: 'active', version: 1 },
  ]
  const preferences = { locale: 'cs-CZ' as string | null, time_zone: null as string | null, version: 2 }
  const bundles = new Map<string, { messages: Record<string, string>; version: number }>([['en', { messages: { 'nav.accounts': 'Accounts', 'common.save': 'Save' }, version: 4 }]])
  type Code = { list: string; code: string; label: string; active: boolean; order: number; version: number }
  const reasonCodes: Code[] = [
    { list: 'deal_loss', code: 'price', label: 'Cena', active: true, order: 1, version: 1 },
    { list: 'deal_loss', code: 'out_sold', label: 'Konkurence', active: true, order: 2, version: 1 },
    { list: 'deal_loss', code: 'no_decision', label: 'Bez rozhodnutí', active: false, order: 3, version: 2 },
    { list: 'lead_disqualification', code: 'lost', label: 'Ztracený zájem', active: true, order: 1, version: 1 },
    { list: 'lead_disqualification', code: 'cannot_contact', label: 'Nelze kontaktovat', active: true, order: 2, version: 1 },
  ]
  const DEAL1 = '30000000-0000-4000-8000-000000000001'
  const activities: Activity[] = [
    { id: '90000000-0000-4000-8000-000000000001', kind: 'call', occurred_at: '2026-12-02T09:30:00Z', subject: 'Úvodní hovor', body_snippet: 'Zájem o licenci na 20 uživatelů', deal_id: DEAL1, account_id: null, contact_id: null, lead_id: null, actor_id: ME, source_system: 'crm', duration_seconds: null },
    { id: '90000000-0000-4000-8000-000000000002', kind: 'email', occurred_at: '2026-12-01T15:00:00Z', subject: 'Nabídka', body_snippet: 'Posílám nabídku v příloze', deal_id: DEAL1, account_id: null, contact_id: null, lead_id: null, actor_id: OTHER, source_system: 'mail_m365', duration_seconds: null },
    // Poznámka s fotkou tabule ze schůzky jako příloha aktivity (ADR-51).
    { id: '90000000-0000-4000-8000-000000000003', kind: 'note', occurred_at: '2026-12-03T14:00:00Z', subject: 'Po schůzce', body_snippet: 'Na tabuli rozpis licencí, fotka v příloze', contact_id: '20000000-0000-4000-8000-000000000001', account_id: null, deal_id: null, lead_id: null, actor_id: ME, source_system: 'crm', duration_seconds: null },
  ]
  const tasks: Task[] = [
    { id: '91000000-0000-4000-8000-000000000001', title: 'Poslat upravenou nabídku', due_at: '2026-01-05T09:00:00Z', status: 'open', assignee_id: ME, related: { deal_id: DEAL1 }, version: 1 },
    { id: '91000000-0000-4000-8000-000000000002', title: 'Ověřit IČO', due_at: '2099-01-05T09:00:00Z', status: 'open', assignee_id: ME, related: { account_id: '10000000-0000-4000-8000-000000000000' }, version: 1 },
    // Úkol po výmazu osobních údajů nese jen značku (ADR-128).
    { id: '91000000-0000-4000-8000-000000000003', title: 'anonymized', due_at: '2099-02-05T09:00:00Z', status: 'open', assignee_id: ME, related: { account_id: '10000000-0000-4000-8000-000000000000' }, anonymized_at: '2026-12-01T10:00:00Z', version: 2 },
  ]
  type StoredAttachment = Attachment & { revision: number }
  const attachments: StoredAttachment[] = [
    { id: '80000000-0000-4000-8000-000000000001', document_id: '81000000-0000-4000-8000-000000000001', version: 1, parent_type: 'deal', parent_id: '30000000-0000-4000-8000-000000000001', filename: 'smlouva.pdf', mime: 'application/pdf', size_bytes: 250_000, sha256: 'a'.repeat(64), status: 'available', source: 'upload', uploaded_by: ME, created_at: '2026-12-01T10:00:00Z', revision: 2 },
    // Přílohy firmy, kontaktu a poznámky pro ukázku souvisejících seznamů a časové osy.
    { id: '80000000-0000-4000-8000-000000000002', document_id: '81000000-0000-4000-8000-000000000002', version: 1, parent_type: 'account', parent_id: accounts[0]!.id, filename: 'rámcová smlouva.pdf', mime: 'application/pdf', size_bytes: 480_000, sha256: 'b'.repeat(64), status: 'available', source: 'upload', uploaded_by: ME, created_at: '2026-11-20T10:00:00Z', revision: 2 },
    { id: '80000000-0000-4000-8000-000000000003', document_id: '81000000-0000-4000-8000-000000000003', version: 1, parent_type: 'contact', parent_id: '20000000-0000-4000-8000-000000000001', filename: 'vizitka Eva Malá.jpg', mime: 'image/jpeg', size_bytes: 92_000, sha256: 'c'.repeat(64), status: 'available', source: 'upload', uploaded_by: ME, created_at: '2026-11-25T10:00:00Z', revision: 2 },
    { id: '80000000-0000-4000-8000-000000000004', document_id: '81000000-0000-4000-8000-000000000004', version: 1, parent_type: 'activity', parent_id: '90000000-0000-4000-8000-000000000003', filename: 'tabule po schůzce.jpg', mime: 'image/jpeg', size_bytes: 1_400_000, sha256: 'd'.repeat(64), status: 'available', source: 'upload', uploaded_by: ME, created_at: '2026-12-03T14:05:00Z', revision: 2 },
    // Hlasová poznámka k téže poznámce (ADR-169). Ukázka v prohlížeči ji přehraje z obsahu v paměti.
    { id: '80000000-0000-4000-8000-000000000005', document_id: '81000000-0000-4000-8000-000000000005', version: 1, parent_type: 'activity', parent_id: '90000000-0000-4000-8000-000000000003', filename: 'Hlasová poznámka 3. 12. 2026 14-10.wav', mime: 'audio/wav', size_bytes: VOICE_SAMPLE.size, sha256: 'e'.repeat(64), status: 'available', source: 'upload', uploaded_by: ME, created_at: '2026-12-03T14:10:00Z', revision: 2 },
  ]
  const uploads: { url: string; headers: Record<string, string>; size: number }[] = []
  // Stažené soubory exportu (ADR-193) a uživatelé označení jako neaktivní v Keycloaku (ADR-138).
  const downloads: { path: string; filename: string; type: string; text: string }[] = []
  const inactiveUsers = new Set<string>(opts.inactiveUsers ?? [])
  // Vlastní pole ukázky (ADR-196 až ADR-199): Obor u firmy a osobní údaj Datum narození u kontaktu.
  const customFields = fakeCustomFields(
    {
      me: SELF,
      can: (p) => user.permissions!.includes(p),
      policy: <T,>(key: string) => policies.values[key] as T,
      userActive: (id) => users.some((u) => u.id === id) && !inactiveUsers.has(id),
      record: (entity, id) => {
        if (entity === 'account') {
          const a = accounts.find((x) => x.id === id)
          return a ? { inScope: a.owner_id === SELF || a.owner_id === ME, active: a.status === 'active', label: a.name } : undefined
        }
        if (entity === 'contact') {
          const c = contacts.find((x) => x.id === id)
          return c ? { inScope: true, active: c.status === 'active' && !c.anonymized_at, label: [c.first_name, c.last_name].filter(Boolean).join(' '), ...(c.anonymized_at ? { anonymized: true } : {}) } : undefined
        }
        if (entity === 'lead') {
          const l = leads.find((x) => x.id === id)
          return l ? { inScope: true, active: !l.anonymized_at, label: [l.first_name, l.last_name].filter(Boolean).join(' ') } : undefined
        }
        const d = deals.find((x) => x.id === id)
        return d ? { inScope: dealInScope(d), active: true, label: d.name } : undefined
      },
    },
    [...fakeCustomFieldSeed(OTHER), ...fakeManagedFieldSeed(OTHER, MARKETING_CLIENT_ID)],
  )
  // Validační pravidla, rozložení a mapování konverze (ADR-200 až ADR-203) se stejným vyhodnocením jako API.
  const config = fakeConfig({ me: SELF, other: OTHER, can: (p) => user.permissions!.includes(p) })
  // Integrační klienti a odběry webhooků (ADR-214 až ADR-219).
  const integrations = fakeIntegrations({ me: SELF, other: OTHER, can: (p) => user.permissions!.includes(p) })
  const layouts = fakeLayouts({
    me: SELF,
    roles: () => user.roles ?? [],
    can: (p) => user.permissions!.includes(p),
    policy: <T,>(key: string) => policies.values[key] as T,
    customFields: () => customFields.fields,
    locale: () => user.effective_locale ?? 'cs-CZ',
    today: () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Prague', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()),
  })
  const OBOR = ['energetika', 'it', 'strojirenstvi']
  accounts.forEach((a, i) => {
    if (i < 6) a.custom = { obor: OBOR[i % 3]! }
  })
  if (contacts[0]) {
    contacts[0].custom = { datum_narozeni: '1984-05-17', mk_skore: '72' }
    contacts[0].preferred_locale = 'cs'
  }
  // Shoda kontaktů v duplicitách nese datum narození u obou, karta nabídne volbu hodnoty (ADR-205).
  const dupContact = contacts.find((c) => c.id === C3)
  if (dupContact) dupContact.custom = { datum_narozeni: '1984-05-18' }
  // Historie změn vlastních polí první firmy (ADR-207).
  if (accounts[0]) {
    customFields.recordChanges('account', accounts[0].id, {}, { obor: 'strojirenstvi' }, 'user', '2026-12-18T09:30:00Z')
    customFields.recordChanges('account', accounts[0].id, { obor: 'strojirenstvi' }, { obor: 'energetika' }, 'user', '2026-12-22T14:05:00Z')
  }
  // Obsah nahraných souborů podle URL nahrání. S blobDownloads (ukázka v prohlížeči) ho stažení vydá jako adresu blob:,
  // jinak testy dostanou adresu s3.test.
  const blobDownloads = opts.blobDownloads ?? false
  const contents = new Map<string, Blob>([['https://s3.test/put/80000000-0000-4000-8000-000000000005', VOICE_SAMPLE]])
  const opened: string[] = []
  const publicAttachment = ({ revision: _r, ...a }: StoredAttachment): Attachment => ({ ...a })
  const latest = () => {
    const byDoc = new Map<string, StoredAttachment>()
    for (const a of attachments) if (a.status === 'available' && (byDoc.get(a.document_id)?.version ?? 0) < a.version) byDoc.set(a.document_id, a)
    return [...byDoc.values()]
  }
  const LEAD_TRANSITIONS: Record<string, string[]> = { new: ['contacted', 'qualified', 'disqualified'], contacted: ['qualified', 'disqualified'], qualified: ['disqualified'], disqualified: ['new'] }
  // Jednorázové chyby pro další volání dané operace.
  const failNext = new Map<string, ApiError>()
  // Řazení jako v API (ADR-125): minus sestupně, prázdné hodnoty na konci, text podle češtiny.
  const sorted = <T extends { id: string }>(items: T[], sort: unknown) => {
    if (typeof sort !== 'string') return items
    const desc = sort.startsWith('-')
    const key = sort.replace(/^-/, '')
    const value = (x: T) => {
      const v = (x as Record<string, unknown>)[key]
      return v && typeof v === 'object' && 'amount' in v ? Number((v as { amount: string }).amount) : (v as string | number | null | undefined)
    }
    return [...items].sort((x, y) => {
      const a = value(x)
      const b = value(y)
      if (a == null || b == null) return a == null ? (b == null ? 0 : 1) : -1
      const c = typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b), 'cs')
      return desc ? -c : c
    })
  }
  const page = <T extends { id: string }>(all: T[], q: Query = {}) => {
    const items = sorted(all, q.sort)
    const start = q.cursor ? items.findIndex((x) => x.id === q.cursor) + 1 : 0
    const limit = Number(q.limit ?? 50)
    const slice = items.slice(start, start + limit)
    return { items: slice, next_cursor: start + limit < items.length ? slice.at(-1)!.id : null }
  }

  type Gate = { process_type: 'presales' | 'discount_approval' | 'legal_review'; required_outcome: 'completed' | 'approved' }
  type Stage = Pipeline['stages'][number]
  const pipelineOf = (d: Deal) => pipelines.find((p) => p.id === d.pipeline_id)!
  // Brány, které přechod do cílové fáze kontroluje, podle StageGate (ADR-72, ADR-87). Přechod vpřed kontroluje brány všech otevřených
  // fází až po cílovou, výhra všech otevřených fází i fáze výhry. Znovuotevření jako přechod vpřed, návrat a prohra nic.
  const applicableGates = (d: Deal, to: Stage): Gate[] => {
    const stages = pipelineOf(d).stages.filter((x) => !x.archived)
    const from = stages.find((x) => x.id === d.stage_id)
    const open = stages.filter((x) => !x.is_won && !x.is_lost)
    if (to.is_lost) return []
    if (to.is_won) return [...open, to].flatMap((x) => (x.gates ?? []) as Gate[])
    if (d.status === 'open' && from && to.order <= from.order) return []
    return open.filter((x) => x.order <= to.order).flatMap((x) => (x.gates ?? []) as Gate[])
  }
  // Úrovně schválení slevy podle pravidel slev (ADR-50, ADR-77). Prahy částek jen ve stejné měně, bez přepočtu kurzem.
  // Maržová podmínka se neuplatní, protože funkce margin_rules v ukázce nemá nákupní ceny (ADR-81, ADR-155).
  const thresholdMet = (thresholds: { amount: string; currency: string }[], currency: string, discount: number) => {
    const threshold = thresholds.find((m) => m.currency === currency)
    return threshold ? discount >= Number(threshold.amount) : discount > 0
  }
  const approvalRules = (d: Deal) => {
    if (!d.list_amount || !d.amount || d.list_amount.currency !== d.amount.currency) return []
    const list = Number(d.list_amount.amount)
    const discount = list - Number(d.amount.amount)
    const percent = list > 0 ? (discount / list) * 100 : 0
    return discountRules
      .filter((r) => r.active !== false)
      .filter((r) => {
        const conditions = [
          r.min_discount_percent === null || r.min_discount_percent === undefined ? null : percent >= r.min_discount_percent - 1e-9,
          // Bez prahu v měně obchodu je podmínka částky splněná pro každou kladnou slevu jako v API (ADR-181).
          !r.min_discount_amounts?.length ? null : thresholdMet(r.min_discount_amounts, d.amount.currency, discount),
        ].filter((c): c is boolean => c !== null)
        return conditions.length > 0 && (r.combine === 'all' ? conditions.every(Boolean) : conditions.some(Boolean))
      })
      .sort((a, b) => a.level - b.level)
  }
  // Kdo smí podprocesy řešit a schvalovat, stejně jako v modulu processes API (instances.ts, discounts.ts).
  // Oprávnění ostatních uživatelů se odvozuje z jejich rolí podle katalogu kontraktu jako knownUser v API (ADR-56).
  const rolePermissions = (roles: readonly string[] = []) => PERMISSIONS.filter((p) => p.roles.some((r) => roles.includes(r))).map((p) => p.name)
  const permissionsOf = (u: User) => (u.id === SELF ? user.permissions! : rolePermissions(u.roles))
  const WRITE_ROLES = PERMISSIONS.find((p) => p.name === 'crm:processes:write')!.roles
  const QUEUE_ROLES = PERMISSIONS.find((p) => p.name === 'crm:processes:queue')!.roles
  const roleCanWrite = (role: string) => WRITE_ROLES.includes(role)
  // Fronta role potřebuje roli s crm:processes:write i crm:processes:queue (ADR-175).
  const roleWorksQueue = (role: string) => roleCanWrite(role) && QUEUE_ROLES.includes(role)
  const canWrite = (id: string) => !!users.find((u) => u.id === id)?.roles?.some(roleCanWrite)
  // Člen fronty role: má roli a obě oprávnění práce z fronty (queueMember).
  const queueMember = (role: string | null | undefined) => !!role && !!user.roles?.includes(role as never) && ['crm:processes:write', 'crm:processes:queue'].every((p) => user.permissions!.includes(p))
  const ownerOf = (x: Pick<ProcessInstance, 'parent_type' | 'parent_id'>) =>
    (x.parent_type === 'deal' ? deals.find((d) => d.id === x.parent_id)?.owner_id : leads.find((l) => l.id === x.parent_id)?.owner_id) ?? null
  // Podproces jako z API: vlastník rodiče podle aktuálního obchodu nebo leadu (presentInstance, ADR-97).
  const presentProcess = (x: ProcessInstance): ProcessInstance => ({ ...structuredClone(x), parent_owner_id: ownerOf(x), access: accessOf(x) })
  type StageDef = ProcessDefinition['stages'][number]
  // Role řešitelů fáze: fronta role, jinak resolver_roles definice (resolverRolesFor, ADR-175).
  const rolesFor = (def: ProcessDefinition, stage: StageDef | undefined) => (stage?.assignee_role ? [stage.assignee_role as string] : def.resolver_roles?.length ? (def.resolver_roles as string[]) : null)
  // Řešitel nesmí být vlastník rodiče, musí mít crm:processes:write a povolenou roli (eligible, ADR-97, ADR-175).
  const eligible = (id: string, ownerId: string | null, roles: string[] | null) => id !== ownerId && canWrite(id) && (!roles || !!users.find((u) => u.id === id)?.roles?.some((r) => roles.includes(r)))
  // Fronta role má držitele mimo vlastníka rodiče a role má obě oprávnění fronty (roleQueueAvailable, ADR-76, ADR-97, ADR-175).
  const roleQueueAvailable = (role: string, ownerId: string | null) => roleWorksQueue(role) && users.some((u) => u.id !== ownerId && !!u.roles?.includes(role as never))
  // Řešitel fáze: pevný uživatel z definice, fronta role, nebo dosavadní řešitel (assignmentFor).
  const assignmentFor = (def: ProcessDefinition, stage: StageDef, ownerId: string | null, carry: string | null) => {
    const roles = rolesFor(def, stage)
    if (stage.assignee_user_id) return eligible(stage.assignee_user_id, ownerId, roles) ? { assignee_id: stage.assignee_user_id, assignee_role: null, unassigned: false } : { assignee_id: null, assignee_role: null, unassigned: true }
    if (stage.assignee_role) return { assignee_id: null, assignee_role: stage.assignee_role, unassigned: !roleQueueAvailable(stage.assignee_role, ownerId) }
    if (carry && eligible(carry, ownerId, roles)) return { assignee_id: carry, assignee_role: null, unassigned: false }
    return { assignee_id: null, assignee_role: null, unassigned: true }
  }
  // Přihlášený uživatel jako přidělený řešitel, nebo člen fronty role, který není vlastníkem rodiče (isActor).
  const isActor = (x: ProcessInstance) => {
    if (x.status !== 'active' || x.unassigned) return false
    if (x.assignee_id) return x.assignee_id === SELF
    return queueMember(x.assignee_role) && SELF !== ownerOf(x)
  }
  // Výjimka podprocesu pro volajícího (resolverAccess): aktivní, s řešitelem volajícím, nebo ve frontě, jejímž je členem.
  const resolverAccess = (x: ProcessInstance) => x.status === 'active' && !x.unassigned && (x.assignee_id ? x.assignee_id === SELF : queueMember(x.assignee_role))
  // Výjimka z rozsahu dat po dobu přidělení (scopeExceptions, ADR-92, ADR-99): aktivní podproces s řešitelem
  // přihlášeným uživatelem nebo s frontou jeho role.
  const scopeException = (match: (x: ProcessInstance) => boolean) =>
    processes.some((x) => match(x) && resolverAccess(x))
  // Rozsah dat posuzovatelky jsou jen vlastní záznamy (ADR-174). Ostatní uživatelé ukázky vidí vše.
  const dealInScope = (d: Deal) => !legal || d.owner_id === SELF
  const dealVisible = (d: Deal) => dealInScope(d) || scopeException((x) => x.parent_type === 'deal' && x.parent_id === d.id)
  // Rodič podprocesu v rozsahu dat. Leady ukázky vlastní Jana, posuzovatelka je v rozsahu nemá (ADR-174).
  const parentInScope = (x: Pick<ProcessInstance, 'parent_type' | 'parent_id'>) =>
    x.parent_type === 'deal' ? !!deals.find((d) => d.id === x.parent_id && dealInScope(d)) : !legal || leads.find((l) => l.id === x.parent_id)?.owner_id === SELF
  // Proč volající podproces vidí, po provedení operace (presentInstance, ADR-175).
  const accessOf = (x: ProcessInstance): ProcessInstance['access'] => (parentInScope(x) ? 'scope' : resolverAccess(x) ? 'resolver' : 'none')
  const processVisible = (x: ProcessInstance) => parentInScope(x) || resolverAccess(x)
  const attachmentVisible = (a: StoredAttachment) =>
    !legal || deals.some((d) => a.parent_type === 'deal' && d.id === a.parent_id && dealInScope(d)) || scopeException((x) => x.subject_attachment_id === a.id)
  // Nadřízení uživatele podle hierarchie platné dnes, od přímého nahoru (managerChain, ADR-58).
  const managerChain = (userId: string) => {
    const today = new Date().toISOString().slice(0, 10)
    const chain: string[] = []
    let current: string | null = userId
    while (current) {
      const manager: string | null = assignments.find((a) => a.user_id === current && a.valid_from <= today && (!a.valid_to || a.valid_to >= today))?.manager_id ?? null
      if (!manager || manager === userId || chain.includes(manager)) break
      chain.push(manager)
      current = manager
    }
    return chain
  }
  type Resolved = { approver_id: string | null; approver_role: NonNullable<User['roles']>[number] | null; unassigned: boolean; cause: 'rule' | 'escalated' }
  // Schvalovatel úrovně se určuje při jejím přidělení. Nesmí to být vlastník obchodu, žadatel ani schvalovatel jiné úrovně.
  // Nedostupného řeší politika approver_unavailable_action, escalate jde výš v hierarchii vlastníka (resolveApprover, ADR-76, ADR-86).
  const resolveApprover = (r: DiscountRule, ownerId: string, requesterId: string, excluded: string[], escalate: boolean): Resolved => {
    const blocked = new Set([ownerId, requesterId, ...excluded])
    const ok = (id: string) => !blocked.has(id) && canWrite(id)
    const chain = managerChain(ownerId)
    const level = r.approver.kind === 'manager_level' ? (r.approver.manager_level ?? 1) : 1
    const fromChain = (start: number): Resolved | null => {
      const candidates = escalate ? chain.slice(start) : chain.slice(start, start + 1)
      const i = candidates.findIndex(ok)
      return i < 0 ? null : { approver_id: candidates[i]!, approver_role: null, unassigned: false, cause: i === 0 && start === level - 1 ? 'rule' : 'escalated' }
    }
    const none: Resolved = { approver_id: null, approver_role: null, unassigned: true, cause: 'rule' }
    if (r.approver.kind === 'manager_level') return fromChain(level - 1) ?? none
    const role = r.approver.role!
    if (roleWorksQueue(role) && users.some((u) => !blocked.has(u.id) && !!u.roles?.includes(role))) return { approver_id: null, approver_role: role, unassigned: false, cause: 'rule' }
    const up = escalate ? fromChain(0) : null
    return up ? { ...up, cause: 'escalated' } : none
  }
  const assignLevel = (res: Resolved, r: DiscountRule) => ({
    decision: 'pending' as const,
    approver_id: res.approver_id,
    approver_role: res.approver_role,
    unassigned: res.unassigned,
    assignment_cause: res.cause,
    assigned_at: '2026-12-04T09:00:00Z',
    due_at: r.sla_hours ? inHours(r.sla_hours) : null,
  })
  // Schvalovatel aktuální úrovně, u fronty role její držitel mimo vlastníka, žadatele a schvalovatele jiných úrovní (canDecide).
  const canDecide = (x: ProcessInstance) => {
    const steps = x.approval?.steps ?? []
    const step = steps.find((st) => st.decision === 'pending')
    if (!step || step.unassigned) return false
    if (SELF === ownerOf(x) || SELF === x.requested_by) return false
    if (steps.some((st) => st.level !== step.level && (st.approver_id === SELF || st.decided_by === SELF))) return false
    if (step.approver_id) return step.approver_id === SELF
    return queueMember(step.approver_role)
  }
  const sameMoney = (a?: { amount: string; currency: string } | null, b?: { amount: string; currency: string } | null) => (a?.currency ?? null) === (b?.currency ?? null) && Number(a?.amount ?? NaN) === Number(b?.amount ?? NaN)
  // Stav brány podle GateStatus (ADR-119). Schválení slevy splní bránu jen se snapshotem shodným s aktuálním obchodem (ADR-65).
  const gateStatus = (d: Deal, g: Gate) => {
    const mine = processes.filter((p) => p.parent_type === 'deal' && p.parent_id === d.id && p.type === g.process_type)
    const done = mine.find((p) => p.status === g.required_outcome)
    if (done) {
      const snap = done.approval?.snapshot
      const matches = g.process_type !== 'discount_approval' || (sameMoney(snap?.amount, d.amount) && sameMoney(snap?.list_amount, d.list_amount))
      return { ...g, satisfied: matches, reason: matches ? ('satisfied' as const) : ('approval_mismatch' as const), process_id: done.id }
    }
    if (g.process_type === 'discount_approval' && !approvalRules(d).length) return { ...g, satisfied: true, reason: 'not_required' as const, process_id: null }
    const running = mine.find((p) => p.status === 'active')
    return { ...g, satisfied: false, reason: running ? ('in_progress' as const) : ('missing' as const), process_id: running?.id ?? null }
  }

  // Pravidla přechodu podle DealStageChange a StageGate. Brány vyhodnocuje stejně jako getDealGates.
  const changeStage = (id: string, b: { stage_id: string; closed_at?: string; loss_reason_code?: string; reason?: string }, ifMatch: number) => {
    const d = deals.find((x) => x.id === id)!
    if (ifMatch !== d.version) throw apiProblem(412, 'precondition-failed')
    const stages = pipelineOf(d).stages
    const to = stages.find((s) => s.id === b.stage_id)!
    const from = stages.find((s) => s.id === d.stage_id)!
    const toStatus = to.is_won ? 'won' : to.is_lost ? 'lost' : 'open'
    if (d.status !== 'open' && !b.reason) throw apiProblem(422, 'validation', undefined, [{ field: 'reason', key: 'api.deals.znovuotevreni_vyzaduje_duvod' }])
    if (to.is_lost && !b.loss_reason_code) throw apiProblem(422, 'validation', undefined, [{ field: 'loss_reason_code', key: 'api.deals.povinne_pri_prohre' }])
    const unmet = applicableGates(d, to).map((g) => gateStatus(d, g)).filter((g) => !g.satisfied)
    if (unmet.length) {
      // Skutečný přechod neshodné schválení zneplatní (ADR-65).
      for (const g of unmet) if (g.reason === 'approval_mismatch') Object.assign(processes.find((p) => p.id === g.process_id)!, { status: 'invalidated' })
      // Titulek, detail a texty bran z katalogu textů jako v API (gatesProblem, ADR-110).
      throw apiProblem(409, 'invalid-transition', { key: 'api.deals.gates_unmet' }, unmet.map((g) => ({ field: 'gates', key: 'api.deals.gate_unmet', params: { process_type: g.process_type, required_outcome: g.required_outcome } })))
    }
    const next = {
      stage_id: to.id,
      status: toStatus,
      probability: to.probability,
      closed_at: toStatus === 'open' ? null : (b.closed_at ?? null),
      actual_amount: toStatus === 'won' ? d.amount : null,
      loss_reason_code: toStatus === 'lost' ? b.loss_reason_code : null,
      version: d.version + 1,
    }
    layouts.check('deal', 'transition', { ...d }, { ...d, ...next })
    Object.assign(d, next)
    const entries = history.get(id) ?? []
    entries.push({ id: entries.length + 1, occurred_at: '2026-12-03T09:00:00Z', actor_id: SELF, change_type: toStatus === 'open' ? (from.is_won || from.is_lost ? 'reopened' : 'stage_changed') : 'closed', cause: 'user', from_stage_id: from.id, to_stage_id: to.id, transient: false })
    history.set(id, entries)
    return { ...d }
  }

  // Reporty nad sémantickou vrstvou (ADR-183 až ADR-186). Záznamy ukázky převedené na pole katalogu, rozsah dat
  // přihlášeného jako obchodník (vlastní záznamy, lead bez vlastníka), popisky z dat ukázky a přepočet přes kurzy ukázky.
  const stageById = (id: string) => pipelines.flatMap((p) => p.stages).find((s) => s.id === id)
  // Vlastní pole jsou v katalogu reportů pod klíčem cf_<klíč> (ADR-199).
  const cf = (x: { custom?: Record<string, unknown> }) => Object.fromEntries(Object.entries(x.custom ?? {}).map(([k, v]) => [`cf_${k}`, v]))
  const reportRecords: Record<string, () => ReportRecord[]> = {
    account: () => accounts.map((a) => ({ ...cf(a), id: a.id, name: a.name, ico: a.ico, status: a.status, owner_id: a.owner_id, legal_entity_id: a.legal_entity_id, created_at: '2026-11-01T09:00:00Z', updated_at: '2026-11-01T09:00:00Z' })),
    contact: () => contacts.map((c) => ({ ...cf(c), id: c.id, first_name: c.first_name, last_name: c.last_name, email: c.email, phone: c.phone, account_id: c.account_id, status: c.status, master_source: c.master_source, owner_id: c.owner_id, legal_entity_id: c.legal_entity_id, anonymized: !!c.anonymized_at, created_at: '2026-11-02T09:00:00Z' })),
    lead: () => leads.filter((l) => !l.merged_into_id).map((l) => ({ ...cf(l), id: l.id, first_name: l.first_name, last_name: l.last_name, company_name: l.company_name, email: l.email, phone: l.phone, source: l.source, status: l.status, owner_id: l.owner_id, legal_entity_id: l.legal_entity_id, disqualification_reason_code: l.disqualification_reason_code, first_response_due_at: l.first_response_due_at, anonymized: !!l.anonymized_at, created_at: '2026-11-03T09:00:00Z' })),
    deal: () =>
      deals.map((d) => ({
        ...cf(d), id: d.id, name: d.name, account_id: d.account_id, primary_contact_id: d.primary_contact_id ?? null, pipeline_id: d.pipeline_id, stage_id: d.stage_id, status: d.status, forecast_category: d.forecast_category,
        currency: d.amount.currency, amount: d.amount.amount, list_amount: d.list_amount?.amount ?? null, actual_amount: d.actual_amount?.amount ?? null, probability: String(d.probability), expected_close_date: d.expected_close_date,
        closed_at: d.closed_at, owner_id: d.owner_id, legal_entity_id: d.legal_entity_id, loss_reason_code: d.loss_reason_code, on_hold: d.on_hold, on_hold_until: d.on_hold_until, has_line_items: false, reopened_count: '0',
        created_at: '2026-11-05T09:00:00Z', __currency: d.amount.currency, __status: d.status,
      })),
    activity: () => activities.map((a) => ({ id: a.id, kind: a.kind, occurred_at: a.occurred_at, subject: a.subject, account_id: a.account_id, contact_id: a.contact_id, deal_id: a.deal_id, lead_id: a.lead_id, actor_id: a.actor_id, source_system: a.source_system, duration_seconds: a.duration_seconds === null || a.duration_seconds === undefined ? null : String(a.duration_seconds), created_at: a.occurred_at })),
    task: () => tasks.map((t) => ({ id: t.id, title: t.title, due_at: t.due_at, status: t.status, assignee_id: t.assignee_id, created_by: t.assignee_id, account_id: t.related?.account_id ?? null, deal_id: t.related?.deal_id ?? null, lead_id: t.related?.lead_id ?? null, created_at: t.due_at })),
  }
  const OWNER_FIELD: Record<string, string> = { account: 'owner_id', contact: 'owner_id', lead: 'owner_id', deal: 'owner_id', activity: 'actor_id', task: 'assignee_id' }
  const reports = fakeReports({
    me: SELF,
    customFields: () => customFields.fields,
    can: (p) => user.permissions!.includes(p),
    enabled: (m) => features.find((f) => f.key === `module.${m}`)?.enabled !== false,
    records: (entity) => reportRecords[entity]!(),
    inScope: (entity, r) => r[OWNER_FIELD[entity]!] === SELF || (entity === 'lead' && r.owner_id === null) || (entity === 'task' && r.created_by === SELF),
    label: (kind, id) => {
      if (kind === 'user') return { label: users.find((u) => u.id === id)?.display_name ?? null }
      if (kind === 'account') return { label: accounts.find((a) => a.id === id)?.name ?? null }
      if (kind === 'contact') {
        const c = contacts.find((x) => x.id === id)
        return c ? (c.anonymized_at ? { label: null, anonymized: true } : { label: [c.first_name, c.last_name].filter(Boolean).join(' ') }) : undefined
      }
      if (kind === 'lead') {
        const l = leads.find((x) => x.id === id)
        return l ? (l.anonymized_at ? { label: null, anonymized: true } : { label: [l.first_name, l.last_name].filter(Boolean).join(' ') }) : undefined
      }
      if (kind === 'deal') return { label: deals.find((d) => d.id === id)?.name ?? null }
      if (kind === 'stage') return { label: stageById(id)?.name ?? null }
      if (kind === 'pipeline') return { label: pipelines.find((p) => p.id === id)?.name ?? null }
      if (kind === 'legal_entity') return { label: legalEntities.find((e) => e.id === id)?.name ?? null }
      if (kind.startsWith('reason:')) return { label: reasonCodes.find((c) => `reason:${c.list}` === kind && c.code === id)?.label ?? null }
      return undefined
    },
    convert: (amount, currency, target, date) => {
      try {
        const c = fx.get('/v1/currency-conversion', { amount, from: currency, to: target, date }) as CurrencyConversion
        return { amount: c.result.amount, provisional: c.provisional, rateDate: c.rate_date }
      } catch {
        return 'missing'
      }
    },
    policy: <T,>(key: string) => policies.values[key] as T,
    today: () => zonedInput(new Date(), 'Europe/Prague').slice(0, 10),
    teamMembers: (teamId) => assignments.filter((a) => a.team_id === teamId && !a.valid_to).map((a) => a.user_id),
    myTeam: () => assignments.find((a) => a.user_id === SELF && !a.valid_to)?.team_id ?? null,
    inactive: (id) => inactiveUsers.has(id),
    userCan: (id, p) => {
      const u = users.find((x) => x.id === id)
      return !!u && permissionsOf(u).includes(p)
    },
    userTeam: (id) => assignments.find((a) => a.user_id === id && !a.valid_to)?.team_id ?? null,
  })

  const api: Api = {
    async get<T>(path: string, query?: Query) {
      calls.push({ method: 'GET', path, ...(query ? { query } : {}) })
      const fail = failNext.get(`GET ${path}`)
      if (fail) {
        failNext.delete(`GET ${path}`)
        throw fail
      }
      if (path.startsWith('/v1/import/')) {
        const handled = imports.get(path, query)
        if (handled !== NOT_HANDLED) return handled as T
      }
      if (path.startsWith('/v1/settings/config/')) {
        const handled = config.get(path)
        if (handled !== NOT_HANDLED) return handled as T
      }
      if (path.startsWith('/v1/settings/integration-clients') || path.startsWith('/v1/webhook-')) {
        const handled = integrations.get(path, query as Record<string, unknown> | undefined)
        if (handled !== NOT_HANDLED) return handled as T
      }
      if (path.startsWith('/v1/settings/calendars')) {
        const handled = calendars.get(path, query)
        if (handled !== undefined) return handled as T
      }
      if (path.startsWith('/v1/exchange-rates') || path === '/v1/exchange-rate-runs' || path === '/v1/currency-conversion' || path.startsWith('/v1/settings/exchange-rates/')) {
        const handled = fx.get(path, query)
        if (handled !== undefined) return handled as T
      }
      if (path.startsWith('/v1/settings/custom-fields') || path.startsWith('/v1/custom-fields/')) {
        const handled = customFields.get(path, query)
        if (handled !== undefined) return handled as T
      }
      if (/^\/v1\/(settings\/)?(validation-rules|page-layouts|record-fields|lead-conversion-mapping)/.test(path)) {
        const handled = layouts.get(path, query)
        if (handled !== undefined) return handled as T
      }
      if (path.startsWith('/v1/reports') || path.startsWith('/v1/dashboards')) {
        const handled = reports.get(path, query)
        if (handled !== undefined) return structuredClone(handled) as T
      }
      if (path === '/v1/users/me') return user as T
      if (path === '/v1/users') {
        // Seznam uživatelů vyžaduje crm:users:read jako v kontraktu, UI pak jména nezobrazí.
        if (!user.permissions!.includes('crm:users:read')) throw forbidden('crm:users:read')
        // Uživatelé se mohou načíst až po záznamech. UI musí jména doplnit i potom.
        if (opts.slowUsers) await new Promise((r) => setTimeout(r, 150))
        // Oprávnění ostatních uživatelů podle rolí jako knownUser v API, výběr řešitele podle nich filtruje (ADR-175).
        return { items: users.map((u) => ({ ...u, permissions: permissionsOf(u) })) } as T
      }
      if (path.startsWith('/v1/i18n/messages/')) {
        const code = path.split('/').pop()!
        if (code === 'cs-CZ' || query?.resolved !== false) return { locale: 'cs-CZ', messages: MESSAGES, missing_keys: [], version: 0 } as T
        const b = bundles.get(code) ?? { messages: {}, version: 1 }
        return { locale: code, messages: { ...b.messages }, missing_keys: Object.keys(MESSAGES).filter((k) => !(k in b.messages)), version: b.version } as T
      }
      if (path === '/v1/notifications') return { items: structuredClone(notifications), next_cursor: null, unread_count: notifications.filter((n) => !n.read_at).length } as T
      if (path === '/v1/views') return { items: views.filter((v) => v.entity_type === query?.entity_type && v.status === 'active' && (v.visibility === 'team' || v.created_by === SELF)).map((v) => structuredClone(v)) } as T
      if (path === '/v1/audit') {
        const events = [
          { id: 2, occurred_at: '2026-12-03T10:00:00Z', actor_type: 'user', actor_id: OTHER, action: 'deal.reopened', outcome: 'success', entity_type: 'deal', entity_id: '30000000-0000-4000-8000-000000000002', changed_fields: ['stage_id'], reason: 'Zákazník se vrátil' },
          { id: 1, occurred_at: '2026-12-02T09:00:00Z', actor_type: 'system', actor_id: null, action: 'deal.hold_expired', outcome: 'success', entity_type: 'deal', entity_id: '30000000-0000-4000-8000-000000000001', changed_fields: ['on_hold'], reason: null },
          { id: 3, occurred_at: '2026-12-04T07:00:00Z', actor_type: 'user', actor_id: ME, action: 'user.sensitive_access_changed', outcome: 'success', entity_type: 'user', entity_id: OTHER, changed_fields: ['crm:audit:read'], reason: null },
        ]
        const match = (e: (typeof events)[number]) =>
          (!query?.action || e.action === query.action) && (!query?.actor_id || e.actor_id === query.actor_id) && (!query?.entity_type || e.entity_type === query.entity_type) && (!query?.entity_id || e.entity_id === query.entity_id)
        return { items: events.filter(match), next_cursor: null } as T
      }
      if (path === '/v1/settings/mail-visibility') return { items: mailSettings.map((x) => ({ ...x })) } as T
      if (path === '/v1/users/me/preferences') return { ...preferences } as T
      if (path === '/v1/settings/locales') return { items: locales.filter((l) => l.enabled || query?.include_disabled).map((l) => ({ ...l })) } as T
      if (path === '/v1/settings/policies') return structuredClone(policies) as T
      if (path === '/v1/settings/features') return { items: structuredClone(features) } as T
      if (path === '/v1/pipelines') return { items: structuredClone(pipelines) } as T
      if (path === '/v1/settings/discount-rules') return { items: structuredClone(discountRules) } as T
      if (path === '/v1/process-definitions') return { items: structuredClone(definitions) } as T
      if (path === '/v1/privacy/erasure-requests') return { items: erasures.filter((r) => !query?.status || r.status === query.status).map((r) => structuredClone(r)), next_cursor: null } as T
      if (path === '/v1/record-links') return { items: links.filter((l) => l.entity_type === query?.entity_type && l.record_ids.includes(String(query?.record_id)) && l.status === 'active').map((l) => structuredClone(l)) } as T
      if (path === '/v1/dedupe/candidates') return { items: dedupe.filter((c) => c.status === (query?.status ?? 'open')).map((c) => structuredClone(c)), next_cursor: null } as T
      if (path === '/v1/org/teams') return { items: structuredClone(teams) } as T
      if (path === '/v1/org/assignments') {
        const at = query?.at ? String(query.at) : null
        return {
          items: assignments.filter((a) => (!query?.user_id || a.user_id === query.user_id) && (!at || (a.valid_from <= at && (!a.valid_to || a.valid_to >= at)))).map((a) => ({ ...a })),
          next_cursor: null,
        } as T
      }
      if (path === '/v1/settings/roles') return { items: structuredClone(roles) } as T
      if (path === '/v1/settings/role-changes') return { items: roleChanges.filter((c) => !query?.status || c.status === query.status).map((c) => ({ ...c })), next_cursor: null } as T
      if (path === '/v1/legal-entities') return { items: legalEntities.map((e) => ({ ...e })) } as T
      if (path === '/v1/settings/reason-codes') return { items: reasonCodes.filter((c) => c.list === query?.list && (c.active || query?.include_inactive)).map((c) => ({ ...c })) } as T
      if (path === '/v1/leads') return page(leads.filter((l) => (query?.active === undefined || OPEN.includes(l.status) === query.active) && (!query?.status || l.status === query.status) && (!query?.converted_account_id || l.converted_account_id === query.converted_account_id)), query) as T
      const lm = path.match(/^\/v1\/leads\/([^/]+)$/)
      if (lm) {
        const l = leads.find((x) => x.id === lm[1])
        if (!l) throw apiProblem(404, 'not-found')
        return { ...l } as T
      }
      if (path === '/v1/activities') {
        const keys = ['account_id', 'contact_id', 'deal_id', 'lead_id'] as const
        // Počet příloh jako v API: dokumenty s dostupnou verzí, se zapnutým modulem příloh (ADR-137).
        const withFiles = features.find((f) => f.key === 'module.attachments')?.enabled !== false
        const count = (id: string) => latest().filter((x) => x.parent_type === 'activity' && x.parent_id === id).length
        return { items: activities.filter((a) => keys.every((k) => !query?.[k] || a[k] === query[k])).map((a) => (withFiles ? { ...a, attachment_count: count(a.id) } : { ...a })), next_cursor: null } as T
      }
      if (path === '/v1/tasks') {
        const rel = (['deal_id', 'account_id', 'lead_id', 'contact_id'] as const).find((k) => query?.[k])
        return {
          items: tasks
            .filter((x) => (!query?.status || x.status === query.status) && (!query?.assignee_id || x.assignee_id === query.assignee_id) && (!rel || x.related?.[rel] === query?.[rel]))
            .sort((a, b) => a.due_at.localeCompare(b.due_at)),
          next_cursor: null,
        } as T
      }
      // Metadata jedné přílohy, například posuzované verze v detailu podprocesu. Rozsah dat hlídá versioned (ADR-99).
      if (/^\/v1\/attachments\/[^/]+$/.test(path)) return (await api.versioned<T>('GET', path)).body
      if (path === '/v1/attachments') {
        // Seznam příloh výjimku řešitele nemá, záznam mimo rozsah dat vrací prázdný seznam (listAttachments, ADR-99).
        const outside = query?.parent_type === 'deal' && !deals.some((d) => d.id === query?.parent_id && dealInScope(d))
        return { items: outside ? [] : latest().filter((a) => a.parent_type === query?.parent_type && a.parent_id === query?.parent_id).map(publicAttachment), next_cursor: null } as T
      }
      if (path === '/v1/processes') {
        if (query?.parent_id === L(2)) return { items: [{ id: '70000000-0000-4000-8000-000000000001', type: 'presales', status: 'completed' }], next_cursor: null } as T
        const q = query?.queue
        // Fronta role vyžaduje obě oprávnění práce z fronty (ADR-175).
        if (q === 'role' && !['crm:processes:write', 'crm:processes:queue'].every((p) => user.permissions!.includes(p))) throw forbidden('crm:processes:queue')
        const items = processes.filter((x) =>
          q === 'mine' ? x.status === 'active' && x.assignee_id === SELF
          // Vlastník rodiče není řešitelem z fronty role, úkol k vlastnímu záznamu mu fronta neukáže (listProcesses, ADR-97).
          : q === 'role' ? x.status === 'active' && !x.assignee_id && !x.unassigned && queueMember(x.assignee_role) && ownerOf(x) !== SELF
          : q === 'unassigned' ? x.status === 'active' && x.unassigned
          // Mimo frontu jen podprocesy s rodičem v rozsahu dat (listProcesses, ADR-99).
          : (!query?.parent_id || x.parent_id === query.parent_id) && parentInScope(x))
        return { items: items.map(presentProcess), next_cursor: null } as T
      }
      const pd = path.match(/^\/v1\/process-definitions\/(.+)$/)
      if (pd) return definitions.find((x) => x.id === pd[1]) as T
      const ph = path.match(/^\/v1\/processes\/(.+)\/history$/)
      if (ph) {
        // Historie podprocesu má stejnou výjimku jako detail (listProcessHistory, ADR-99).
        const x = processes.find((y) => y.id === ph[1])
        if (!x || !processVisible(x)) throw apiProblem(404, 'not-found')
        return { items: processHistory.get(ph[1]!) ?? [], next_cursor: null } as T
      }
      const pm = path.match(/^\/v1\/processes\/([^/]+)$/)
      if (pm) {
        const x = processes.find((y) => y.id === pm[1])
        if (!x || !processVisible(x)) throw apiProblem(404, 'not-found')
        return presentProcess(x) as T
      }
      if (path === '/v1/accounts') return page(accounts.filter((a) => !query?.q || a.name.includes(String(query.q)) || a.ico === query.q), query) as T
      if (path === '/v1/search') {
        // Zjednodušená shoda pro testy obrazovek, skutečné pravidlo shody testuje API.
        const q = String(query?.q).toLowerCase()
        const limit = Number(query?.limit ?? 5)
        const found = accounts.filter((a) => a.name.toLowerCase().includes(q))
        const contactHits = contacts.filter((c) => (c.last_name ?? '').toLowerCase().includes(q))
        const groups = [
          { type: 'account', items: found.slice(0, limit).map((a) => ({ id: a.id, type: 'account', title: a.name, subtitle: a.ico ?? null, status: a.status })), has_more: found.length > limit },
          { type: 'contact', items: contactHits.map((c) => ({ id: c.id, type: 'contact', title: `${c.first_name} ${c.last_name}`, subtitle: c.email ?? null, status: c.status })), has_more: false },
        ].filter((g) => !query?.type || g.type === query.type)
        return { groups } as T
      }
      // Stav souhlasu z Marketingu (ADR-237): kontakt Eva Malá odebírá, jiný kontakt Marketing nezná, Eva Malová
      // ukazuje nedostupný Marketing jako 503 connector-unavailable.
      const consents = path.match(/^\/v1\/(contacts|leads)\/([^/]+)\/marketing-consents$/)
      if (consents) {
        if (consents[2] === '20000000-0000-4000-8000-000000000003') throw apiProblem(503, 'connector-unavailable', { key: 'api.marketing.marketing_nedostupny' })
        if (consents[2] !== C1) return { found: false, suppressed: false, consents: [], fetched_at: '2026-12-29T10:00:00Z' } as T
        return {
          found: true,
          suppressed: false,
          consents: [
            { purpose: 'newsletter', purpose_type: 'marketing', label: 'Novinky a pozvánky', label_translations: { en: 'News and invitations' }, status: 'granted', changed_at: '2026-12-02T08:15:00Z' },
            { purpose: 'tracking', purpose_type: 'tracking', label: 'Měření otevření a kliknutí', label_translations: {}, status: 'withdrawn', changed_at: '2026-12-10T12:00:00Z' },
          ],
          fetched_at: '2026-12-29T10:00:00Z',
        } as T
      }
      if (path === '/v1/contacts') {
        const q = String(query?.q ?? '').toLowerCase()
        return page(contacts.filter((c) => (!query?.account_id || c.account_id === query.account_id) && (!q || (c.last_name ?? '').toLowerCase().startsWith(q) || c.email === q)), query) as T
      }
      const cm = path.match(/^\/v1\/contacts\/([^/]+)$/)
      if (cm) {
        const c = contacts.find((x) => x.id === cm[1])
        if (!c) throw apiProblem(404, 'not-found')
        return { ...c } as T
      }
      if (path === '/v1/deals') return page(deals.filter((d) => dealInScope(d) && (!query?.account_id || d.account_id === query.account_id) && (!query?.contact_id || d.primary_contact_id === query.contact_id) && (!query?.status || d.status === query.status)), query) as T
      const gm = path.match(/^\/v1\/deals\/(.+)\/gates$/)
      if (gm) {
        // Stejné vyhodnocení jako přechod, bez vedlejších účinků (getDealGates). Schválení slevy obchodu Licence běží jako P(2).
        // Stav bran výjimku řešitele nemá (ADR-119), obchod mimo rozsah dat vrací 404.
        const d = deals.find((x) => x.id === gm[1])
        if (!d || !dealInScope(d)) throw apiProblem(404, 'not-found')
        const stages = [...pipelineOf(d).stages]
          .sort((a, b) => a.order - b.order)
          .filter((x) => !x.archived && x.id !== d.stage_id)
          .map((x) => ({ stage_id: x.id, gates: applicableGates(d, x).map((g) => gateStatus(d, g)) }))
          .filter((x) => x.gates.length)
        return { stages } as T
      }
      const h = path.match(/^\/v1\/deals\/(.+)\/history$/)
      if (h) {
        // Historie obchodu výjimku řešitele nemá (ADR-99), obchod mimo rozsah dat vrací 404.
        const d = deals.find((x) => x.id === h[1])
        if (!d || !dealInScope(d)) throw apiProblem(404, 'not-found')
        return { items: history.get(h[1]!) ?? [], next_cursor: null } as T
      }
      const dm = path.match(/^\/v1\/deals\/([^/]+)$/)
      if (dm) {
        const d = deals.find((x) => x.id === dm[1])
        if (!d || !dealVisible(d)) throw apiProblem(404, 'not-found')
        // Obchod mimo rozsah dat je vidět jen výjimkou řešitele (getDeal, ADR-175).
        return { ...d, access: dealInScope(d) ? 'scope' : 'resolver' } as T
      }
      const m = path.match(/^\/v1\/accounts\/(.+)$/)
      if (m) {
        const a = accounts.find((x) => x.id === m[1])
        if (!a) throw apiProblem(404, 'not-found')
        return { ...a } as T
      }
      throw new Error(`fakeApi: GET ${path}`)
    },
    async post<T>(path: string, body: unknown, o: unknown) {
      calls.push({ method: 'POST', path, body, opts: o })
      const fail = failNext.get(`POST ${path}`)
      if (fail) {
        failNext.delete(`POST ${path}`)
        throw fail
      }
      if (path.startsWith('/v1/import/')) {
        const handled = imports.post(path, body, o as { ifMatch?: number })
        if (handled !== NOT_HANDLED) return handled as T
      }
      if (path.startsWith('/v1/settings/config/')) {
        const handled = config.post(path, body as Record<string, unknown>, o as { ifMatch?: number })
        if (handled !== NOT_HANDLED) return handled as T
      }
      if (path.startsWith('/v1/settings/integration-clients') || path.startsWith('/v1/webhook-')) {
        const handled = integrations.post(path, body as Record<string, unknown>, o as { ifMatch?: number })
        if (handled !== NOT_HANDLED) return handled as T
      }
      if (path.startsWith('/v1/settings/calendars')) {
        const handled = calendars.post(path, body as Record<string, unknown>)
        if (handled !== undefined) return handled as T
      }
      if (path.startsWith('/v1/settings/exchange-rates/')) {
        const handled = fx.post(path, body)
        if (handled !== undefined) return handled as T
      }
      if (path.startsWith('/v1/reports') || path.startsWith('/v1/dashboards')) {
        const handled = reports.post(path, body, o as { ifMatch?: number })
        if (handled !== undefined) return structuredClone(handled) as T
      }
      const rch = path.match(/^\/v1\/settings\/role-changes\/(.+)\/(decision|withdraw)$/)
      if (rch) {
        const c = roleChanges.find((x) => x.id === rch[1])!
        if ((o as { ifMatch: number }).ifMatch !== c.version) throw apiProblem(412, 'precondition-failed')
        if (rch[2] === 'decision' && c.requested_by === SELF) throw apiProblem(403, 'forbidden', { key: 'api.access.approver_must_differ' })
        const decision = (body as { decision?: string }).decision
        Object.assign(c, { status: rch[2] === 'withdraw' ? 'withdrawn' : decision === 'approve' ? 'approved' : 'rejected', version: c.version + 1 })
        if (c.status === 'approved') {
          const r = roles.find((x) => x.role === c.role)!
          r.permissions = [...new Set([...r.permissions, ...c.added])].filter((p) => !c.removed.includes(p))
        }
        return { ...c } as T
      }
      const nrm = path.match(/^\/v1\/notifications\/(.+)\/read$/)
      if (nrm) {
        const n = notifications.find((x) => x.id === nrm[1])!
        n.read_at ??= '2026-12-04T10:00:00Z'
        return structuredClone(n) as T
      }
      if (path === '/v1/notifications/read-all') {
        const unread = notifications.filter((n) => !n.read_at)
        for (const n of unread) n.read_at = '2026-12-04T10:00:00Z'
        return { updated: unread.length } as T
      }
      if (path === '/v1/record-links') {
        const b = body as RecordLink
        const l: RecordLink = { id: `98000000-0000-4000-8000-00000000000${links.length + 1}`, entity_type: b.entity_type, record_ids: b.record_ids, source: 'manual', status: 'active', created_by: SELF, created_at: '2026-12-04T09:00:00Z', version: 1 }
        links.push(l)
        return structuredClone(l) as T
      }
      const rlm = path.match(/^\/v1\/record-links\/(.+)\/remove$/)
      if (rlm) {
        const l = links.find((x) => x.id === rlm[1])!
        if ((o as { ifMatch: number }).ifMatch !== l.version) throw apiProblem(412, 'precondition-failed')
        Object.assign(l, { status: 'removed', removal_cause: 'manual', removal_reason_code: (body as { reason_code?: string }).reason_code ?? null, version: l.version + 1 })
        return structuredClone(l) as T
      }
      if (path === '/v1/views') {
        const v = { ...(body as SavedView), id: `97000000-0000-4000-8000-00000000000${views.length + 1}`, team_id: (body as SavedView).team_id ?? null, created_by: SELF, status: 'active' as const, version: 1 }
        views.push(v)
        return structuredClone(v) as T
      }
      const vam = path.match(/^\/v1\/views\/(.+)\/archive$/)
      if (vam) {
        const v = views.find((x) => x.id === vam[1])!
        if ((o as { ifMatch: number }).ifMatch !== v.version) throw apiProblem(412, 'precondition-failed')
        Object.assign(v, { status: 'archived', version: v.version + 1 })
        return structuredClone(v) as T
      }
      if (path === '/v1/settings/mail-visibility') {
        const b = body as MailVisibilitySetting
        const existing = mailSettings.find((x) => x.scope_type === b.scope_type && x.scope_id === b.scope_id)
        if (existing && (o as { ifMatch?: number }).ifMatch === undefined) throw apiProblem(428, 'precondition-required')
        if (existing && (o as { ifMatch: number }).ifMatch !== existing.version) throw apiProblem(412, 'precondition-failed')
        const next = { ...b, changed_by: SELF, changed_at: '2026-12-04T09:00:00Z', version: (existing?.version ?? 0) + 1 }
        if (existing) Object.assign(existing, next)
        else mailSettings.push(next)
        return { ...next } as T
      }
      if (path === '/v1/settings/locales') {
        const b = body as Locale
        const l: Locale = { id: '98000000-0000-4000-8000-000000000099', code: b.code, name: b.name, enabled: b.enabled ?? false, fallback: b.fallback ?? 'cs-CZ', coverage: 0, version: 1 }
        locales.push(l)
        return { ...l } as T
      }
      if (path === '/v1/privacy/erasure-requests') {
        const b = body as ErasureRequest & { include_linked_ids?: string[] }
        const r: ErasureRequest = { id: '96000000-0000-4000-8000-000000000099', subject_type: b.subject_type, subject_id: b.subject_id, status: 'requested', reason_code: b.reason_code, requested_by: SELF, requested_at: '2026-12-03T12:00:00Z', included_records: [{ record_type: b.subject_type, record_id: b.subject_id, inclusion: 'subject' }], version: 1 }
        erasures.unshift(r)
        return structuredClone(r) as T
      }
      // Prominutí potvrzení pozastaveného klienta (ADR-250): jen čekající potvrzení, jen pozastavený klient, jen schvalovatel.
      const wv = path.match(/^\/v1\/privacy\/erasure-requests\/([^/]+)\/participants\/([^/]+)\/waiver$/)
      if (wv) {
        if (!user.permissions!.includes('crm:privacy:approve')) throw apiProblem(403, 'forbidden')
        const r = erasures.find((x) => x.id === wv[1])
        const p = r?.participants?.find((x) => x.client_id === wv[2])
        if (!r || !p) throw apiProblem(404, 'not-found')
        if (p.status !== 'due') throw apiProblem(409, 'invalid-transition', { key: 'api.privacy.prominout_jen_cekajici_potvrzeni' })
        if (p.client_status !== 'suspended') throw apiProblem(409, 'invalid-transition', { key: 'api.privacy.prominout_jen_pozastaveneho_klienta' })
        // Oddělení povinností stejně jako API (ADR-257).
        if (p.suspended_by_unknown) throw apiProblem(403, 'forbidden', { key: 'api.privacy.prominout_nelze_nezname_pozastaveni' })
        if (p.suspended_by.includes(SELF)) throw apiProblem(403, 'forbidden', { key: 'api.privacy.prominout_nesmi_kdo_pozastavil' })
        Object.assign(p, { status: 'waived', overdue: false, waiver: { reason_code: (body as { reason_code: string }).reason_code, waived_by: SELF, waived_at: '2026-12-29T10:00:00Z' } })
        return structuredClone(p) as T
      }
      const er = path.match(/^\/v1\/privacy\/erasure-requests\/(.+)\/(decision|withdraw|retry)$/)
      if (er) {
        const r = erasures.find((x) => x.id === er[1])!
        if ((o as { ifMatch: number }).ifMatch !== r.version) throw apiProblem(412, 'precondition-failed')
        if (er[2] === 'decision' && r.requested_by === SELF) throw apiProblem(403, 'forbidden', { key: 'api.privacy.o_vlastni_zadosti_o' })
        const status = er[2] === 'withdraw' ? 'withdrawn' : er[2] === 'retry' ? 'processing' : (body as { decision: string }).decision === 'approve' ? 'approved' : 'rejected'
        Object.assign(r, { status, version: (r.version ?? 1) + 1 })
        return structuredClone(r) as T
      }
      const dd = path.match(/^\/v1\/dedupe\/candidates\/(\d+)\/decision$/)
      if (dd) {
        const c = dedupe.find((x) => x.id === Number(dd[1]))!
        if ((o as { ifMatch: number }).ifMatch !== c.version) throw apiProblem(412, 'precondition-failed')
        const decision = body as DedupeDecision
        // Sloučení s vlastními poli (ADR-205): přeživší dostane hodnoty podle volby, sloučený se archivuje.
        if (decision.custom_fields && Object.keys(decision.custom_fields).length && (decision.decision !== 'accept' || !c.record_id || policies.values.dedupe_accept_action === 'link'))
          throw apiProblem(422, 'validation', undefined, [{ field: 'custom_fields', key: 'api.dedupe.volba_poli_jen_pri_slouceni' }])
        if (decision.decision === 'accept' && c.record_id && policies.values.dedupe_accept_action !== 'link') {
          const list = (c.entity_type === 'account' ? accounts : c.entity_type === 'contact' ? contacts : leads) as { id: string; custom?: CustomValues; status?: string; merged_into_id?: string | null; version: number }[]
          const survivorId = decision.survivor === 'record' ? c.record_id : c.candidate_id
          const mergedId = survivorId === c.record_id ? c.candidate_id : c.record_id
          const s = list.find((x) => x.id === survivorId)
          const m = list.find((x) => x.id === mergedId)
          if (s && m) {
            const next = customFields.merge(c.entity_type, s.custom ?? {}, m.custom ?? {}, decision.custom_fields ?? {})
            customFields.recordChanges(c.entity_type, s.id, s.custom ?? {}, next, 'merge')
            Object.assign(s, { custom: next, version: s.version + 1 })
            Object.assign(m, { ...(c.entity_type === 'lead' ? {} : { status: 'archived' }), merged_into_id: s.id, version: m.version + 1 })
          }
        }
        Object.assign(c, { status: decision.decision === 'accept' ? 'accepted' : 'rejected', version: (c.version ?? 1) + 1 })
        return structuredClone(c) as T
      }
      if (path === '/v1/org/teams') {
        const team: Team = { id: '94000000-0000-4000-8000-000000000099', name: (body as TeamWrite).name, status: 'active', version: 1 }
        teams.push(team)
        return { ...team } as T
      }
      if (path === '/v1/org/assignments') {
        const b = body as OrgAssignment
        const previous = assignments.find((a) => a.user_id === b.user_id && !a.valid_to)
        if (previous) Object.assign(previous, { valid_to: '2026-12-02', version: (previous.version ?? 1) + 1 })
        const a: OrgAssignment = { reason: null, ...b, id: '95000000-0000-4000-8000-000000000099', valid_to: null, version: 1 }
        assignments.push(a)
        return { ...a } as T
      }
      if (path === '/v1/settings/discount-rules') {
        const missing = (b: DiscountRule) => (b.min_discount_amounts ? allowedCurrencies().filter((c) => !b.min_discount_amounts!.some((m) => m.currency === c)) : [])
        if (missing(body as DiscountRule).length) throw apiProblem(422, 'validation', undefined, [{ field: 'min_discount_amounts', key: 'api.processes.prah_chybi_pro_meny', params: { currencies: missing(body as DiscountRule) } }])
        const r = { ...(body as DiscountRule), id: '93000000-0000-4000-8000-000000000099', margin_condition_hidden: false, version: 1 }
        discountRules.push(r)
        return structuredClone(r) as T
      }
      if (path === '/v1/settings/custom-fields') return customFields.post(path, body) as T
      if (path === '/v1/settings/validation-rules' || path === '/v1/settings/page-layouts') return layouts.post(path, body) as T
      if (path === '/v1/pipelines') {
        const b = body as Pipeline
        const created: Pipeline = { ...b, id: '50000000-0000-4000-8000-000000000099', version: 1, stages: b.stages.map((st, i) => ({ ...st, id: st.id ?? `52000000-0000-4000-8000-00000000000${i}` })) }
        pipelines.push(created)
        return structuredClone(created) as T
      }
      if (path === '/v1/settings/reason-codes') {
        const b = body as Code
        if (reasonCodes.some((c) => c.list === b.list && c.code === b.code)) throw apiProblem(409, 'conflict', { key: 'api.settings.kod_v_ciselniku_uz' })
        const c: Code = { ...b, active: b.active ?? true, order: b.order ?? 0, version: 1 }
        reasonCodes.push(c)
        return { ...c } as T
      }
      if (path === '/v1/activities') {
        const a = { id: `90000000-0000-4000-8000-0000000000${String(activities.length + 10)}`, actor_id: SELF, source_system: 'crm', account_id: null, contact_id: null, deal_id: null, lead_id: null, duration_seconds: null, ...(body as object) } as Activity
        activities.unshift(a)
        return a as T
      }
      if (path === '/v1/tasks') {
        const b = body as Partial<Task>
        const task = { id: `91000000-0000-4000-8000-0000000000${String(tasks.length + 10)}`, status: 'open', assignee_id: b.assignee_id ?? SELF, version: 1, ...b } as Task
        tasks.push(task)
        return task as T
      }
      if (path === '/v1/processes') {
        const b = body as { type: 'presales' | 'discount_approval' | 'legal_review'; parent_type: 'deal' | 'lead'; parent_id: string; assignee_id?: string; attachment_id?: string }
        const parent = deals.find((d) => d.id === b.parent_id)
        const ownerId = ownerOf(b)
        const def = definitions.find((d) => d.type === b.type)!
        const id = `70000000-0000-4000-8000-0000000000${String(90 + processes.length)}`
        // Na záznamu smí běžet nejvýš jeden aktivní podproces každého typu (unikátní index instances_one_active).
        const running = processes.some((x) => x.parent_type === b.parent_type && x.parent_id === b.parent_id && x.type === b.type && x.status === 'active')
        if (b.type === 'discount_approval') {
          // Úrovně a snapshot z pravidel slev. Obchod, který schválení nevyžaduje, vrací approval-not-required (ADR-50, ADR-72).
          const rules = approvalRules(parent!)
          if (!rules.length) throw apiProblem(422, 'approval-not-required', { key: 'api.processes.brana_discount_approval_je' })
          const escalate = policies.values.approver_unavailable_action === 'escalate'
          // reject_start odmítne spuštění, pokud některou úroveň nelze obsadit už teď (ADR-76).
          if (!escalate) {
            const taken: string[] = []
            for (const r of rules) {
              const res = resolveApprover(r, parent!.owner_id!, SELF, taken, false)
              if (res.unassigned) throw apiProblem(422, 'validation', undefined, [{ field: 'parent_id', key: 'api.processes.uroven_nema_dostupneho_schvalovatele', params: { level: r.level } }])
              if (res.approver_id) taken.push(res.approver_id)
            }
          }
          if (running) throw apiProblem(409, 'conflict', { key: 'api.processes.schvaleni_slevy_uz_na' })
          const created = proc(id, def, {
            parent_name: parent!.name, assignee_id: null, assignee_role: null, requested_by: SELF, started_at: '2026-12-04T09:00:00Z', due_at: null,
            approval: {
              required_level: rules.at(-1)!.level,
              snapshot: { amount: parent!.amount!, list_amount: parent!.list_amount!, discount_percent: parent!.discount_percent ?? undefined },
              steps: rules.map((r, i) => ({ level: r.level, decision: 'waiting' as const, approver_id: null, approver_role: null, ...(i === 0 ? assignLevel(resolveApprover(r, parent!.owner_id!, SELF, [], escalate), r) : {}) })),
            },
          })
          const first = created.approval!.steps![0]!
          Object.assign(created, { assignee_id: first.approver_id ?? null, assignee_role: first.approver_role ?? null, unassigned: !!first.unassigned })
          processes.unshift(created)
          processHistory.set(id, [{ id: 1, occurred_at: '2026-12-04T09:00:00Z', actor_id: SELF, change_type: 'started', to_stage_id: created.stage_id }])
          return presentProcess(created) as T
        }
        // Zvolený řešitel nesmí být vlastník rodiče, jinak řešitele určí první fáze definice (startProcess, ADR-97).
        if (b.assignee_id && !eligible(b.assignee_id, ownerId, rolesFor(def, [...def.stages].sort((a, c) => a.order - c.order)[0]))) throw apiProblem(422, 'validation', undefined, [{ field: 'assignee_id', key: 'api.processes.resitel_neni_znam_nema' }])
        const assignment = b.assignee_id ? { assignee_id: b.assignee_id, assignee_role: null, unassigned: false } : assignmentFor(def, def.stages[0]!, ownerId, SELF)
        if (running) throw apiProblem(409, 'conflict', { key: 'api.processes.podproces_stejneho_typu_uz' })
        const created = proc(id, def, { parent_type: b.parent_type, parent_id: b.parent_id, parent_name: parent?.name ?? 'Lead', requested_by: SELF, started_at: '2026-12-04T09:00:00Z', ...assignment, due_at: null })
        processes.unshift(created)
        processHistory.set(id, [{ id: 1, occurred_at: '2026-12-04T09:00:00Z', actor_id: SELF, change_type: 'started', to_stage_id: created.stage_id }])
        return presentProcess(created) as T
      }
      const pa = path.match(/^\/v1\/processes\/(.+)\/(transition|decision|cancel|assignee)$/)
      if (pa) {
        const x = processes.find((y) => y.id === pa[1])!
        // Podproces mimo rozsah dat bez výjimky řešitele se tváří jako neexistující (loadVisible, ADR-99).
        if (!processVisible(x)) throw apiProblem(404, 'not-found')
        if ((o as { ifMatch: number }).ifMatch !== x.version) throw apiProblem(412, 'precondition-failed')
        const b = body as { stage_id?: string; outcome?: string; comment?: string; decision?: string; reason?: string; assignee_id?: string }
        const def = definitions.find((d) => d.id === x.definition_id)!
        const ownerId = ownerOf(x)
        // Ukončený podproces další krok nepřijme (409 invalid-transition). Rozhodnutí kontroluje nejdřív typ (decideApproval).
        if (x.status !== 'active') {
          const key = pa[2] !== 'decision' ? 'api.processes.podproces_je_ukonceny' : x.type === 'discount_approval' ? 'api.processes.schvaleni_je_ukoncene' : 'api.processes.rozhodnuti_je_jen_pro'
          throw apiProblem(409, 'invalid-transition', { key })
        }
        const entries = processHistory.get(x.id) ?? []
        const log = (e: Omit<ProcessHistoryEntry, 'id' | 'occurred_at' | 'actor_id'>) => entries.push({ id: entries.length + 1, occurred_at: `2026-12-04T10:${String(entries.length).padStart(2, '0')}:00Z`, actor_id: SELF, ...e })
        const finish = (status: ProcessInstance['status']) => Object.assign(x, { status, finished_at: '2026-12-04T10:00:00Z' })
        if (pa[2] === 'transition') {
          // Schválení slevy rozhoduje /decision, fázi podpisu posouvá jen konektor DocuSign (ProcessTransition).
          if (x.type === 'discount_approval') throw apiProblem(409, 'invalid-transition', { key: 'api.processes.schvaleni_slevy_se_rozhoduje' })
          // Posouvá jen přidělený řešitel nebo člen fronty role, vlastník rodiče nikdy (ADR-76, ADR-97).
          if (!isActor(x)) throw apiProblem(403, 'forbidden', { key: 'api.processes.only_assignee' })
          const stages = [...def.stages].sort((a, c) => a.order - c.order)
          const current = stages.find((st) => st.id === x.stage_id)!
          if (b.outcome === 'rejected') {
            if (!b.comment) throw apiProblem(422, 'validation', undefined, [{ field: 'comment', key: 'api.schema.required' }])
            if (!current.can_reject) throw apiProblem(409, 'invalid-transition', { key: 'api.processes.v_teto_fazi_nelze' })
            log({ change_type: 'rejected', from_stage_id: current.id, comment: b.comment })
            finish('rejected')
          } else {
            // Jen do následující fáze (transitionProcess).
            const to = stages[stages.indexOf(current) + 1]
            if (current.completion === 'signature') throw apiProblem(409, 'invalid-transition', { key: 'api.processes.fazi_podpisu_posune_jen' })
            if (!to || to.id !== b.stage_id) throw apiProblem(409, 'invalid-transition', { key: 'api.processes.podproces_se_posouva_jen' })
            const terminal = to.terminal_outcome !== 'none'
            const assignment = terminal ? {} : assignmentFor(def, to, ownerId, x.assignee_id ?? null)
            log({ change_type: 'stage_changed', from_stage_id: x.stage_id, to_stage_id: to.id })
            Object.assign(x, { stage_id: to.id, stage_name: to.name, ...assignment })
            if (terminal) {
              log({ change_type: 'completed', to_stage_id: to.id })
              finish(to.terminal_outcome as ProcessInstance['status'])
            }
          }
        }
        if (pa[2] === 'decision') {
          // Schválení posune na další úroveň, nebo proces dokončí. Zamítnutí proces ukončí (decideApproval).
          if (x.type !== 'discount_approval') throw apiProblem(409, 'invalid-transition', { key: 'api.processes.rozhodnuti_je_jen_pro' })
          const steps = x.approval!.steps!
          // Vlastník obchodu, žadatel ani schvalovatel jiné úrovně nerozhoduje (canDecide, ADR-76, ADR-86).
          if (!canDecide(x)) throw apiProblem(403, 'forbidden', { key: 'api.processes.only_current_approver' })
          if (b.decision === 'reject' && !b.comment) throw apiProblem(422, 'validation', undefined, [{ field: 'comment', key: 'api.processes.povinne_pro_reject' }])
          const step = steps.find((st) => st.decision === 'pending')!
          const approved = b.decision === 'approve'
          Object.assign(step, { decision: approved ? 'approved' : 'rejected', decided_by: SELF, decided_at: '2026-12-04T10:00:00Z', comment: b.comment ?? null, approver_id: step.approver_id ?? SELF })
          log({ change_type: 'decision', level: step.level, decision: approved ? 'approved' : 'rejected', comment: b.comment ?? null })
          const following = steps.find((st) => st.decision === 'waiting')
          if (!approved) finish('rejected')
          else if (following) {
            const rule = discountRules.find((r) => r.level === following.level)!
            const escalate = policies.values.approver_unavailable_action === 'escalate'
            const taken = [...steps.map((st) => st.approver_id).filter((v): v is string => !!v), SELF]
            Object.assign(following, assignLevel(resolveApprover(rule, ownerId!, x.requested_by!, taken, escalate), rule))
            Object.assign(x, { assignee_id: following.approver_id ?? null, assignee_role: following.approver_role ?? null, unassigned: !!following.unassigned })
            log({ change_type: 'assigned', level: following.level, assignee_id: following.approver_id ?? null, assignment_cause: following.assignment_cause ?? 'rule' })
          } else {
            const end = def.stages.find((st) => st.terminal_outcome === 'approved')!
            log({ change_type: 'stage_changed', from_stage_id: x.stage_id, to_stage_id: end.id })
            Object.assign(x, { stage_id: end.id, stage_name: end.name })
            finish('approved')
          }
        }
        if (pa[2] === 'cancel') {
          // Ruší řešitel nebo vlastník rodiče, jinak jen s crm:processes:manage (cancelProcess).
          const own = x.assignee_id === SELF || ownerId === SELF
          if (!own && !user.permissions!.includes('crm:processes:manage')) throw forbidden('crm:processes:manage')
          log({ change_type: 'cancelled', comment: b.reason ?? null })
          finish('cancelled')
        }
        if (pa[2] === 'assignee') {
          if (x.type === 'discount_approval') {
            // Přeřazení schvalovatele aktuální úrovně (reassignApprover, ADR-86). Nikdy vlastník, žadatel ani schvalovatel jiné úrovně,
            // u manager_level jen nadřízený vlastníka na stejné nebo vyšší úrovni, u fronty role její držitel nebo nadřízený vlastníka.
            const steps = x.approval!.steps!
            const step = steps.find((st) => st.decision === 'pending')!
            const rule = discountRules.find((r) => r.level === step.level)!
            const blocked = new Set([ownerId, x.requested_by, ...steps.filter((st) => st.level !== step.level).flatMap((st) => [st.approver_id, st.decided_by])])
            const chain = managerChain(ownerId!)
            const target = users.find((u) => u.id === b.assignee_id)
            let allowed = !!b.assignee_id && !blocked.has(b.assignee_id) && canWrite(b.assignee_id)
            if (allowed && rule.approver.kind === 'manager_level') allowed = chain.indexOf(b.assignee_id!) >= (rule.approver.manager_level ?? 1) - 1
            if (allowed && rule.approver.kind === 'role') allowed = !!target?.roles?.includes(rule.approver.role!) || chain.includes(b.assignee_id!)
            if (!allowed) throw apiProblem(422, 'validation', undefined, [{ field: 'assignee_id', key: 'api.processes.schvalovatel_nesplnuje_pravidla_prerazeni' }])
            Object.assign(step, { approver_id: b.assignee_id, approver_role: null, unassigned: false, assignment_cause: 'reassigned' })
          } else if (!b.assignee_id || !eligible(b.assignee_id, ownerId, rolesFor(def, def.stages.find((st) => st.id === x.stage_id)))) {
            // Řešitel předprodeje ani právní kontroly nesmí být vlastník rodiče (reassignProcess, ADR-97).
            throw apiProblem(422, 'validation', undefined, [{ field: 'assignee_id', key: 'api.processes.resitel_neni_znam_nema' }])
          }
          log({ change_type: 'assigned', assignee_id: b.assignee_id ?? null, assignment_cause: 'reassigned', comment: b.reason ?? null })
          Object.assign(x, { assignee_id: b.assignee_id, assignee_role: null, unassigned: false })
        }
        processHistory.set(x.id, entries)
        Object.assign(x, { version: x.version + 1 })
        return presentProcess(x) as T
      }
      if (path === '/v1/leads') {
        const b = body as Partial<Lead> & { custom?: Record<string, unknown> }
        const custom = customFields.apply('lead', 'create', b.custom as never)
        // Lead jen s údaji z požadavku, bez výchozích hodnot vzorového leadu.
        const { company_name: _company, first_name: _first, ...base } = lead(L(9), { email: null })
        const created: Lead = { ...base, ...b, custom }
        layouts.check('lead', 'create', null, created)
        leads.unshift(created)
        return { lead: { ...created }, duplicate_candidate_ids: [L(2)] } as T
      }
      const ls = path.match(/^\/v1\/leads\/(.+)\/(status|convert)$/)
      if (ls) {
        const l = leads.find((x) => x.id === ls[1])!
        if ((o as { ifMatch: number }).ifMatch !== l.version) throw apiProblem(412, 'precondition-failed')
        if (ls[2] === 'convert') {
          const b = body as { account_id?: string; contact_id?: string; create_deal?: boolean; deal_amount?: Deal['amount'] }
          if (b.create_deal && b.deal_amount) requireCurrency('deal_amount', b.deal_amount.currency)
          const next = { status: 'converted' as const, converted_account_id: b.account_id ?? accounts[0]!.id, converted_contact_id: b.contact_id ?? contacts[0]!.id, converted_deal_id: b.create_deal ? deals[0]!.id : null, version: l.version + 1 }
          // Konverze je přechod leadu, pravidla nové firmy, kontaktu a obchodu se nevyhodnocují (ADR-201).
          layouts.check('lead', 'transition', { ...l }, { ...l, ...next })
          Object.assign(l, next)
          return { lead: { ...l }, account_id: l.converted_account_id, contact_id: l.converted_contact_id, deal_id: l.converted_deal_id, transferred_process_ids: [], cancelled_process_ids: [], custom_fields_not_transferred: [] } as T
        }
        const b = body as { status: string; reason_code?: string }
        if (!(LEAD_TRANSITIONS[l.status] ?? []).includes(b.status)) throw apiProblem(409, 'invalid-transition', { key: 'api.leads.prechod_neni_povolen', params: { from: l.status, to: b.status } })
        if (b.status === 'disqualified' && !b.reason_code) throw apiProblem(422, 'validation', undefined, [{ field: 'reason_code', key: 'api.leads.povinne_pro_disqualified' }])
        const next = { status: b.status, disqualification_reason_code: b.status === 'disqualified' ? b.reason_code : null, version: l.version + 1 }
        layouts.check('lead', 'transition', { ...l }, { ...l, ...next })
        Object.assign(l, next)
        return { ...l } as T
      }
      if (path === '/v1/contacts') {
        // Kontakt bez zadaného subjektu převezme subjekt firmy, bez firmy výchozí subjekt jako v API.
        const b = body as { account_id?: string; legal_entity_id?: string }
        const legal_entity_id = b.legal_entity_id ?? accounts.find((a) => a.id === b.account_id)?.legal_entity_id ?? LEGAL_ENTITY
        const custom = customFields.apply('contact', 'create', (body as Contact).custom as never)
        const c: Contact = { id: '20000000-0000-4000-8000-000000000099', status: 'active', version: 1, master_source: 'crm', erasure_pending: false, anonymized_at: null, legal_entity_id, ...(body as object), custom }
        layouts.check('contact', 'create', null, c)
        contacts.unshift(c)
        return { ...c } as T
      }
      const am = path.match(/^\/v1\/contacts\/(.+)\/archive$/)
      if (am) {
        const c = contacts.find((x) => x.id === am[1])!
        if ((o as { ifMatch: number }).ifMatch !== c.version) throw apiProblem(412, 'precondition-failed')
        Object.assign(c, { status: 'archived', version: c.version + 1 })
        return { ...c } as T
      }
      if (path === '/v1/deals') {
        const raw = body as { name: string; account_id: string; pipeline_id: string; stage_id: string; amount: Deal['amount']; owner_id: string; custom?: Record<string, unknown> }
        requireCurrency('amount', raw.amount.currency)
        const b = { ...raw, custom: customFields.apply('deal', 'create', raw.custom as never) }
        const account = accounts.find((a) => a.id === b.account_id)
        const created = deal('30000000-0000-4000-8000-000000000099', b.name, { ...b, account_name: account?.name ?? null, legal_entity_id: account?.legal_entity_id ?? LEGAL_ENTITY })
        layouts.check('deal', 'create', null, created)
        deals.unshift(created)
        return { ...created } as T
      }
      const hm = path.match(/^\/v1\/deals\/(.+)\/hold$/)
      if (hm) {
        const d = deals.find((x) => x.id === hm[1])!
        if ((o as { ifMatch: number }).ifMatch !== d.version) throw apiProblem(412, 'precondition-failed')
        const b = body as { on_hold: boolean; on_hold_until?: string }
        const next = { on_hold: b.on_hold, on_hold_until: b.on_hold ? (b.on_hold_until ?? null) : null, version: d.version + 1 }
        layouts.check('deal', 'update', { ...d }, { ...d, ...next })
        Object.assign(d, next)
        return { ...d } as T
      }
      const pcm = path.match(/^\/v1\/deals\/(.+)\/pipeline$/)
      if (pcm) {
        const d = deals.find((x) => x.id === pcm[1])!
        if ((o as { ifMatch: number }).ifMatch !== d.version) throw apiProblem(412, 'precondition-failed')
        const b = body as { pipeline_id: string; stage_id: string }
        const to = pipelines.find((p) => p.id === b.pipeline_id)!.stages.find((s) => s.id === b.stage_id)!
        const next = { pipeline_id: b.pipeline_id, stage_id: to.id, probability: to.probability, forecast_category: to.forecast_category, version: d.version + 1 }
        layouts.check('deal', 'transition', { ...d }, { ...d, ...next })
        Object.assign(d, next)
        return { ...d } as T
      }
      const sm = path.match(/^\/v1\/deals\/(.+)\/stage$/)
      if (sm) return changeStage(sm[1]!, body as { stage_id: string; closed_at?: string; loss_reason_code?: string; reason?: string }, (o as { ifMatch: number }).ifMatch) as T
      if (path === '/v1/accounts') {
        const b = body as { name: string; ico?: string; owner_id: string; custom?: Record<string, unknown> }
        const custom = customFields.apply('account', 'create', b.custom as never)
        const a: Account = { id: '10000000-0000-4000-8000-999999999999', name: b.name, ico: b.ico ?? null, erp_id: null, dic: null, legal_entity_id: LEGAL_ENTITY, owner_id: b.owner_id, status: 'active', version: 1, custom }
        layouts.check('account', 'create', null, a)
        accounts.unshift(a)
        return a as T
      }
      throw new Error(`fakeApi: POST ${path}`)
    },
    async patch<T>(path: string, body: unknown, o: { ifMatch: number }) {
      calls.push({ method: 'PATCH', path, body, opts: o })
      const fail = failNext.get(`PATCH ${path}`)
      if (fail) {
        failNext.delete(`PATCH ${path}`)
        throw fail
      }
      if (path.startsWith('/v1/settings/integration-clients/') || path.startsWith('/v1/webhook-subscriptions/')) {
        const handled = integrations.patch(path, body as Record<string, unknown>, o)
        if (handled !== NOT_HANDLED) return handled as T
      }
      if (path.startsWith('/v1/reports/') || path.startsWith('/v1/dashboards/')) {
        const handled = reports.patch(path, body, o)
        if (handled !== undefined) return structuredClone(handled) as T
      }
      const vum = path.match(/^\/v1\/views\/([^/]+)$/)
      if (vum) {
        const v = views.find((x) => x.id === vum[1])!
        if (o.ifMatch !== v.version) throw apiProblem(412, 'precondition-failed')
        Object.assign(v, body as Partial<SavedView>, { version: v.version + 1 })
        return structuredClone(v) as T
      }
      if (path === '/v1/settings/policies') {
        if (o.ifMatch !== policies.version) throw apiProblem(412, 'precondition-failed')
        const b = body as { values: Record<string, unknown>; reason: string }
        // Přidaná měna musí být CZK nebo v posledním lístku ČNB jako v API (ADR-181).
        const listed = fx.latestCurrencies()
        const added = (key: string, v: unknown) => (Array.isArray(v) ? v : [v]).map(String).filter((c) => c !== 'CZK' && !(Array.isArray(policies.values[key]) ? (policies.values[key] as string[]) : [policies.values[key]]).includes(c))
        const errors = ['allowed_currencies', 'group_currency'].flatMap((key) => {
          if (!(key in b.values)) return []
          const unknown = added(key, b.values[key]).filter((c) => !listed?.includes(c))
          return unknown.length ? [{ field: `values.${key}`, key: listed === null ? 'api.settings.kurzy_vypnute_jen_czk' : 'api.settings.mena_neni_v_listku', params: { currencies: unknown } }] : []
        })
        if (errors.length) throw apiProblem(422, 'validation', undefined, errors)
        Object.assign(policies.values, b.values)
        Object.assign(policies, { changed_by: SELF, changed_at: '2026-12-03T12:00:00Z', version: policies.version + 1 })
        return structuredClone(policies) as T
      }
      if (path.startsWith('/v1/settings/custom-fields/')) return customFields.patch(path, body, o.ifMatch) as T
      if (path.startsWith('/v1/settings/validation-rules/') || path.startsWith('/v1/settings/page-layouts/')) return layouts.patch(path, body, o.ifMatch) as T
      // Úprava záznamu: vlastní pole podle metadat a validační pravidla nad stavem po zápisu, beze změny se nic nevyhodnocuje.
      const update = <R extends object>(entity: 'account' | 'contact' | 'lead' | 'deal', current: R, changes: object) => {
        const after = { ...current, ...changes }
        if (JSON.stringify(after) !== JSON.stringify(current)) layouts.check(entity, 'update', { ...current } as Record<string, unknown>, after as Record<string, unknown>)
        // Změny vlastních polí jdou do historie záznamu jako v API (ADR-207).
        const c = current as { id: string; custom?: CustomValues }
        if ('custom' in changes) customFields.recordChanges(entity, c.id, c.custom ?? {}, (changes as { custom?: CustomValues }).custom ?? {})
        Object.assign(current, changes, { version: (current as { version: number }).version + 1 })
      }
      // Vlastní pole záznamu se slučují s uloženými a ověřují jako v API (ADR-196).
      const withCustom = (entity: 'account' | 'contact' | 'lead' | 'deal', current: { custom?: Record<string, unknown> }) => {
        const b = body as { custom?: Record<string, unknown> }
        return b.custom === undefined ? body : { ...b, custom: customFields.apply(entity, 'update', b.custom as never, (current.custom ?? {}) as never) }
      }
      const rc = path.match(/^\/v1\/settings\/reason-codes\/([^/]+)\/([^/]+)$/)
      if (rc) {
        const c = reasonCodes.find((x) => x.list === rc[1] && x.code === rc[2])!
        if (o.ifMatch !== c.version) throw apiProblem(412, 'precondition-failed')
        Object.assign(c, body, { version: c.version + 1 })
        return { ...c } as T
      }
      const tk = tasks.find((x) => `/v1/tasks/${x.id}` === path)
      if (tk) {
        if (o.ifMatch !== tk.version) throw apiProblem(412, 'precondition-failed')
        Object.assign(tk, body, { version: tk.version + 1 })
        return { ...tk } as T
      }
      const l = leads.find((x) => `/v1/leads/${x.id}` === path)
      if (l) {
        if (o.ifMatch !== l.version) throw apiProblem(412, 'precondition-failed')
        update('lead', l, withCustom('lead', l) as object)
        return { ...l } as T
      }
      const c = contacts.find((x) => `/v1/contacts/${x.id}` === path)
      if (c) {
        if (o.ifMatch !== c.version) throw apiProblem(412, 'precondition-failed')
        update('contact', c, withCustom('contact', c) as object)
        return { ...c } as T
      }
      const d = deals.find((x) => `/v1/deals/${x.id}` === path)
      if (d) {
        if (o.ifMatch !== d.version) throw apiProblem(412, 'precondition-failed')
        const b = body as Partial<Deal>
        if (b.amount && (b.amount.currency !== d.amount.currency || b.amount.amount !== d.amount.amount)) requireCurrency('amount', b.amount.currency)
        update('deal', d, withCustom('deal', d) as object)
        return { ...d } as T
      }
      const a = accounts.find((x) => `/v1/accounts/${x.id}` === path)!
      if (o.ifMatch !== a.version) throw apiProblem(412, 'precondition-failed')
      update('account', a, withCustom('account', a) as object)
      return { ...a } as T
    },
    async versioned<T>(method: 'GET' | 'POST', path: string, opts: { body?: unknown; idempotencyKey?: string; ifMatch?: number } = {}) {
      calls.push({ method, path, ...(opts.body !== undefined ? { body: opts.body } : {}), opts })
      const fail = failNext.get(`${method} ${path}`)
      if (fail) {
        failNext.delete(`${method} ${path}`)
        throw fail
      }
      // Spuštění a náhled reportu jsou POST bez Idempotency-Key, web je volá přes versioned (ADR-185).
      if (method === 'POST' && (path.startsWith('/v1/reports/') || path.startsWith('/v1/dashboards/'))) {
        const handled = reports.post(path, opts.body, opts.ifMatch !== undefined ? { ifMatch: opts.ifMatch } : undefined)
        if (handled !== undefined) return { body: structuredClone(handled) as T, etag: null }
      }
      const find = (id: string) => attachments.find((a) => a.id === id)!
      if (method === 'POST' && path === '/v1/attachments') {
        const b = opts.body as Attachment & { document_id?: string }
        const doc = b.document_id ?? `81000000-0000-4000-8000-0000000000${String(attachments.length + 10)}`
        const version = attachments.filter((a) => a.document_id === doc).length + 1
        const a: StoredAttachment = { ...b, id: `80000000-0000-4000-8000-0000000000${String(attachments.length + 10)}`, document_id: doc, version, status: 'pending', source: 'upload', uploaded_by: SELF, created_at: '2026-12-03T10:00:00Z', revision: 1 }
        attachments.push(a)
        return { body: { id: a.id, document_id: doc, version, upload_url: `https://s3.test/put/${a.id}`, upload_headers: { 'x-amz-checksum-sha256': 'b64' }, expires_at: '2026-12-03T10:15:00Z' } as T, etag: 1 }
      }
      const m = path.match(/^\/v1\/attachments\/([^/]+)(?:\/(complete|download|archive))?$/)
      if (m) {
        const a = find(m[1]!)
        if (!attachmentVisible(a)) throw apiProblem(404, 'not-found')
        if (method === 'GET') return { body: publicAttachment(a) as T, etag: a.revision }
        if (m[2] === 'download') {
          const blob = contents.get(`https://s3.test/put/${a.id}`)
          const url = blob && blobDownloads ? URL.createObjectURL(blob) : `https://s3.test/get/${a.id}`
          return { body: { download_url: url, expires_at: '2026-12-03T10:15:00Z' } as T, etag: null }
        }
        if (opts.ifMatch !== a.revision) throw apiProblem(412, 'precondition-failed')
        Object.assign(a, { status: m[2] === 'complete' ? 'available' : 'archived', revision: a.revision + 1 })
        return { body: publicAttachment(a) as T, etag: a.revision }
      }
      throw new Error(`fakeApi: ${method} ${path} (versioned)`)
    },
    async download(path: string, body: unknown) {
      calls.push({ method: 'POST', path, body })
      const fail = failNext.get(`POST ${path}`)
      if (fail) {
        failNext.delete(`POST ${path}`)
        throw fail
      }
      const file = reports.exportFile(path, body)
      if (!file) throw new Error(`fakeApi: POST ${path} (download)`)
      downloads.push({ path, filename: file.filename, type: file.blob.type, text: await file.blob.text() })
      return file
    },
    async upload(url: string, headers: Record<string, string>, file: Blob) {
      const fail = failNext.get('PUT storage')
      if (fail) {
        failNext.delete('PUT storage')
        throw fail
      }
      uploads.push({ url, headers, size: file.size })
      contents.set(url, file)
    },
    async put<T>(path: string, body: unknown, o: { ifMatch?: number }): Promise<T> {
      calls.push({ method: 'PUT', path, body, opts: o })
      const fail = failNext.get(`PUT ${path}`)
      if (fail) {
        failNext.delete(`PUT ${path}`)
        throw fail
      }
      if (path.startsWith('/v1/import/')) {
        const handled = imports.put(path, body, o, SELF)
        if (handled !== NOT_HANDLED) return handled as T
      }
      if (path === '/v1/settings/lead-conversion-mapping') return layouts.put(path, body, o.ifMatch) as T
      if (path.startsWith('/v1/settings/calendars')) {
        const handled = calendars.put(path, body as Record<string, unknown>, o.ifMatch)
        if (handled !== undefined) return handled as T
      }
      const ff = features.find((x) => `/v1/settings/features/${x.key}` === path)
      if (ff) {
        if (ff.locked) throw apiProblem(422, 'validation', undefined, [{ field: 'key', key: 'api.settings.modul_nelze_vypnout', params: { module: ff.module_id } }])
        if (ff.version > 0 && o.ifMatch === undefined) throw apiProblem(428, 'precondition-required')
        if (ff.version > 0 && o.ifMatch !== ff.version) throw apiProblem(412, 'precondition-failed')
        // Závislosti a předpoklady jako v API (ADR-155).
        const want = (body as { enabled: boolean }).enabled
        const on = (id: string) => features.find((x) => x.key === `module.${id}`)!.enabled
        if (ff.kind === 'module') {
          const blocking = want ? ff.depends_on.filter((id) => !on(id)) : ff.dependents.filter(on)
          if (blocking.length) {
            const [detail, field] = want ? ['api.settings.modul_ma_vypnute_zavislosti', 'api.settings.zavislost_vypnuta'] : ['api.settings.modul_ma_zapnute_zavisle', 'api.settings.zavisly_modul_zapnuty']
            throw apiProblem(409, 'module-dependency', { key: detail, params: { module: ff.module_id, modules: blocking.join(', ') } }, blocking.map((id) => ({ field: `module.${id}`, key: field, params: { module: id } })))
          }
        } else if (want && !ff.capability_available) {
          const params = { feature: ff.key, capability: ff.requires_capability }
          throw apiProblem(409, 'capability-missing', { key: 'api.settings.chybi_schopnost', params }, [{ field: 'capability', key: 'api.settings.funkce_vyzaduje_schopnost', params }])
        }
        Object.assign(ff, { enabled: (body as { enabled: boolean }).enabled, changed_by: SELF, changed_at: '2026-12-03T12:00:00Z', version: ff.version + 1 })
        return { ...ff } as T
      }
      const lc = locales.find((x) => `/v1/settings/locales/${x.code}` === path)
      if (lc) {
        if (o.ifMatch !== lc.version) throw apiProblem(412, 'precondition-failed')
        Object.assign(lc, body, { version: lc.version + 1 })
        return { ...lc } as T
      }
      const oa = assignments.find((x) => `/v1/org/assignments/${x.id}` === path)
      if (oa) {
        if (o.ifMatch !== (oa.version ?? 1)) throw apiProblem(412, 'precondition-failed')
        Object.assign(oa, body, { version: (oa.version ?? 1) + 1 })
        return { ...oa } as T
      }
      const dr = discountRules.find((x) => `/v1/settings/discount-rules/${x.id}` === path)
      if (dr) {
        if (o.ifMatch !== dr.version) throw apiProblem(412, 'precondition-failed')
        const missing = (b: DiscountRule) => (b.min_discount_amounts ? allowedCurrencies().filter((c) => !b.min_discount_amounts!.some((m) => m.currency === c)) : [])
        if (missing(body as DiscountRule).length) throw apiProblem(422, 'validation', undefined, [{ field: 'min_discount_amounts', key: 'api.processes.prah_chybi_pro_meny', params: { currencies: missing(body as DiscountRule) } }])
        Object.assign(dr, body, { version: (dr.version ?? 1) + 1 })
        return structuredClone(dr) as T
      }
      const pdf = definitions.find((x) => `/v1/process-definitions/${x.id}` === path)
      if (pdf) {
        if (o.ifMatch !== pdf.version) throw apiProblem(412, 'precondition-failed')
        const b = body as ProcessDefinition
        Object.assign(pdf, b, { version: pdf.version + 1, stages: b.stages.map((st, i) => ({ ...st, id: st.id ?? `${pdf.id}n${i}` })) })
        return structuredClone(pdf) as T
      }
      const tm = teams.find((x) => `/v1/org/teams/${x.id}` === path)
      if (tm) {
        if (o.ifMatch !== tm.version) throw apiProblem(412, 'precondition-failed')
        const b = body as TeamWrite
        if (b.status === 'archived' && assignments.some((a) => a.team_id === tm.id && !a.valid_to)) throw apiProblem(409, 'conflict', { key: 'api.org.tym_ma_platna_nebo' })
        Object.assign(tm, b, { version: tm.version + 1 })
        return { ...tm } as T
      }
      if (path === '/v1/users/me/preferences') {
        if (o.ifMatch !== preferences.version) throw apiProblem(412, 'precondition-failed')
        const b = body as { locale: string | null; time_zone?: string | null }
        Object.assign(preferences, { locale: b.locale, ...(b.time_zone !== undefined ? { time_zone: b.time_zone } : {}), version: preferences.version + 1 })
        Object.assign(user, { time_zone: preferences.time_zone, effective_time_zone: preferences.time_zone ?? legalEntities.find((e) => e.is_default)!.time_zone })
        return { ...preferences } as T
      }
      const bm = path.match(/^\/v1\/i18n\/messages\/(.+)$/)
      if (bm) {
        const b = bundles.get(bm[1]!) ?? { messages: {}, version: 1 }
        if (o.ifMatch !== b.version) throw apiProblem(412, 'precondition-failed')
        const next = { messages: { ...(body as { messages: Record<string, string> }).messages }, version: b.version + 1 }
        bundles.set(bm[1]!, next)
        return { locale: bm[1], messages: next.messages, missing_keys: [], version: next.version } as T
      }
      const rm = path.match(/^\/v1\/settings\/roles\/(.+)$/)
      if (rm) {
        const r = roles.find((x) => x.role === rm[1])!
        if (o.ifMatch !== r.version) throw apiProblem(412, 'precondition-failed')
        const wanted = new Set((body as { permissions: string[] }).permissions)
        const sensitive = new Set(PERMISSIONS.filter((p) => p.sensitive).map((p) => p.name))
        const added = [...wanted].filter((p) => !r.permissions.includes(p) && sensitive.has(p))
        const removed = r.permissions.filter((p) => !wanted.has(p) && sensitive.has(p))
        // Necitlivá část platí hned, citlivá čeká na schválení (ADR-90).
        r.permissions = [...[...wanted].filter((p) => !sensitive.has(p)), ...r.permissions.filter((p) => sensitive.has(p))]
        Object.assign(r, { version: r.version + 1 })
        if (!added.length && !removed.length) return structuredClone(r) as T
        const change: RolePermissionChange = { id: '92000000-0000-4000-8000-000000000099', role: r.role, added, removed, reason: (body as { reason: string }).reason, status: 'pending', requested_by: SELF, requested_at: '2026-12-03T12:00:00Z', version: 1 }
        roleChanges.push(change)
        Object.assign(r, { pending_change_id: change.id })
        return { ...change } as T
      }
      const p = pipelines.find((x) => `/v1/pipelines/${x.id}` === path)
      if (!p) throw new Error(`fakeApi: PUT ${path}`)
      if (o.ifMatch !== (p.version ?? 1)) throw apiProblem(412, 'precondition-failed')
      const b = body as Pipeline
      Object.assign(p, b, { version: (p.version ?? 1) + 1, stages: b.stages.map((st, i) => ({ ...st, id: st.id ?? `53000000-0000-4000-8000-00000000000${i}` })) })
      return structuredClone(p) as T
    },
  }
  return { api, customFields, layouts, config, integrations, calls, downloads, inactiveUsers, imports, fx, reports, accounts, contacts, deals, leads, processes, attachments, activities, tasks, uploads, opened, failNext, problem: apiProblem, ME, OTHER, LEAD_MANAGER, LEGAL, SELF }
}
