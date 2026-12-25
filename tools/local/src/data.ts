// Testovací data lokálního prostředí. Firmy, osoby a adresy jsou smyšlené, domény jsou v rezervované doméně .test.
import type { LocalUser } from './lib.ts'

// Uživatelé lokálního realmu (tools/local/keycloak/crm-realm.template.json). Role nese token, oprávnění odvozuje CRM (ADR-56).
export const USERS = {
  alena: { key: 'alena', id: '10ca1000-0000-4000-8000-000000000001', username: 'alena.adminova', name: 'Alena Adminová' },
  bohumil: { key: 'bohumil', id: '10ca1000-0000-4000-8000-000000000002', username: 'bohumil.spravce', name: 'Bohumil Správce' },
  richard: { key: 'richard', id: '10ca1000-0000-4000-8000-000000000003', username: 'richard.reditel', name: 'Richard Ředitel' },
  marketa: { key: 'marketa', id: '10ca1000-0000-4000-8000-000000000004', username: 'marketa.manazerova', name: 'Markéta Manažerová' },
  ondrej: { key: 'ondrej', id: '10ca1000-0000-4000-8000-000000000005', username: 'ondrej.obchodnik', name: 'Ondřej Obchodník' },
  simona: { key: 'simona', id: '10ca1000-0000-4000-8000-000000000006', username: 'simona.prodejni', name: 'Simona Prodejní' },
  petr: { key: 'petr', id: '10ca1000-0000-4000-8000-000000000007', username: 'petr.technik', name: 'Petr Technik' },
  lucie: { key: 'lucie', id: '10ca1000-0000-4000-8000-000000000008', username: 'lucie.pravnikova', name: 'Lucie Právníková' },
  radek: { key: 'radek', id: '10ca1000-0000-4000-8000-000000000009', username: 'radek.ctenar', name: 'Radek Čtenář' },
  vera: { key: 'vera', id: '10ca1000-0000-4000-8000-00000000000a', username: 'vera.servisni', name: 'Věra Servisní' },
} satisfies Record<string, LocalUser>

export type UserKey = keyof typeof USERS

export const TEAMS = { sales: 'Prodej Praha', support: 'Podpora prodeje', board: 'Vedení obchodu' } as const
export type TeamKey = keyof typeof TEAMS

// Hierarchie: obchodníci → Markéta (1. úroveň schválení slevy) → Richard (2. úroveň). Předprodej a právník pod Richardem.
export const ORG: { user: UserKey; manager: UserKey | null; team: TeamKey | null }[] = [
  { user: 'richard', manager: null, team: 'board' },
  { user: 'marketa', manager: 'richard', team: 'sales' },
  { user: 'ondrej', manager: 'marketa', team: 'sales' },
  { user: 'simona', manager: 'marketa', team: 'sales' },
  { user: 'petr', manager: 'richard', team: 'support' },
  { user: 'lucie', manager: 'richard', team: 'support' },
]

export const SALES_PIPELINE = 'Prodej'
export const SERVICE_PIPELINE = 'Servisní smlouvy'

export const SALES_STAGES = [
  { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
  { name: 'Analýza potřeb', probability: 0.25, forecast_category: 'pipeline', order: 20 },
  { name: 'Nabídka', probability: 0.5, forecast_category: 'best_case', order: 30, gates: [{ process_type: 'presales', required_outcome: 'completed' }] },
  { name: 'Vyjednávání', probability: 0.7, forecast_category: 'commit', order: 40, gates: [{ process_type: 'discount_approval', required_outcome: 'approved' }] },
  // Brána právní kontroly podle definice bez fáze podpisu, jako v pilotu (ADR-144, docs/provoz/docusign-pilot.md).
  { name: 'Smlouva', probability: 0.9, forecast_category: 'commit', order: 50, gates: [{ process_type: 'legal_review', required_outcome: 'completed' }] },
  { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 60, is_won: true },
  { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 70, is_lost: true },
] as const

export const SERVICE_STAGES = [
  { name: 'Návrh', probability: 0.3, forecast_category: 'pipeline', order: 10 },
  { name: 'Podpis', probability: 0.8, forecast_category: 'commit', order: 20 },
  { name: 'Uzavřeno', probability: 1, forecast_category: 'closed', order: 30, is_won: true },
  { name: 'Ztraceno', probability: 0, forecast_category: 'closed', order: 40, is_lost: true },
] as const

export const REASON_CODES = [
  { list: 'deal_loss', code: 'budget', label: 'Nedostatek rozpočtu', order: 50 },
  { list: 'lead_disqualification', code: 'wrong_segment', label: 'Mimo cílový segment', order: 50 },
] as const

// Měny obchodů lokálního prostředí. Výchozí politika allowed_currencies má jen CZK a EUR, seed má obchody v PLN, GBP a USD
// a pravidlo slevy úrovně 2 s prahy pro všech pět měn, proto politiku nastaví explicitně (ADR-181).
export const ALLOWED_CURRENCIES = ['CZK', 'EUR', 'PLN', 'GBP', 'USD'] as const

// Úrovně schválení slevy (ADR-50, ADR-76): přímý nadřízený, nadřízený nadřízeného, fronta role admin. Prahy částky pokrývají
// všechny měny z ALLOWED_CURRENCIES, aby sleva v žádné z nich nevyžadovala schválení jen kvůli chybějícímu prahu (ADR-181).
export const DISCOUNT_RULES = [
  { level: 1, combine: 'any', min_discount_percent: 10, approver: { kind: 'manager_level', manager_level: 1 }, sla_hours: 24 },
  { level: 2, combine: 'any', min_discount_percent: 20, min_discount_amounts: [{ amount: '200000.00', currency: 'CZK' }, { amount: '8000.00', currency: 'EUR' }, { amount: '34000.00', currency: 'PLN' }, { amount: '7000.00', currency: 'GBP' }, { amount: '9000.00', currency: 'USD' }], approver: { kind: 'manager_level', manager_level: 2 }, sla_hours: 48 },
  { level: 3, combine: 'any', min_discount_percent: 30, approver: { kind: 'role', role: 'admin' }, sla_hours: 48 },
] as const

export type AccountSpec = { name: string; ico: string | null; owner: UserKey; domain: string; contacts: [string, string][] }

export const ACCOUNTS: AccountSpec[] = [
  { name: 'Pekárna U Mlýna s.r.o.', ico: '99000101', owner: 'ondrej', domain: 'pekarna-u-mlyna.test', contacts: [['Jana', 'Kovářová'], ['Pavel', 'Mlynář']] },
  { name: 'Strojírny Bystřice a.s.', ico: '99000102', owner: 'ondrej', domain: 'strojirny-bystrice.test', contacts: [['Tomáš', 'Svoboda'], ['Eva', 'Horáková']] },
  { name: 'Zelená Louka Logistik s.r.o.', ico: '99000103', owner: 'simona', domain: 'zelena-louka.test', contacts: [['Martin', 'Dvořák']] },
  { name: 'Hotel Pod Skalou s.r.o.', ico: '99000104', owner: 'simona', domain: 'hotel-pod-skalou.test', contacts: [['Lenka', 'Veselá'], ['Jiří', 'Král']] },
  { name: 'Moravská sklárna s.r.o.', ico: '99000105', owner: 'ondrej', domain: 'moravska-sklarna.test', contacts: [['Petra', 'Benešová']] },
  { name: 'Autoservis Rychlík s.r.o.', ico: '99000106', owner: 'simona', domain: 'autoservis-rychlik.test', contacts: [['Karel', 'Rychlík']] },
  { name: 'Datová studna s.r.o.', ico: '99000107', owner: 'ondrej', domain: 'datova-studna.test', contacts: [['Lucie', 'Marková'], ['David', 'Pokorný']] },
  { name: 'Lékárna Na Rohu s.r.o.', ico: '99000108', owner: 'simona', domain: 'lekarna-na-rohu.test', contacts: [['Hana', 'Němcová']] },
  { name: 'Stavby Horák a syn s.r.o.', ico: '99000109', owner: 'ondrej', domain: 'stavby-horak.test', contacts: [['Josef', 'Horák'], ['Michal', 'Horák']] },
  { name: 'Tiskárna Písmeno s.r.o.', ico: '99000110', owner: 'simona', domain: 'tiskarna-pismeno.test', contacts: [['Alena', 'Černá']] },
  { name: 'Vinařství Na Kopci s.r.o.', ico: '99000111', owner: 'ondrej', domain: 'vinarstvi-na-kopci.test', contacts: [['Zdeněk', 'Procházka']] },
  { name: 'Energie Pro Obce a.s.', ico: '99000112', owner: 'simona', domain: 'energie-pro-obce.test', contacts: [['Ivana', 'Kučerová'], ['Roman', 'Zeman']] },
  { name: 'Kovovýroba Novotný s.r.o.', ico: '99000113', owner: 'marketa', domain: 'kovovyroba-novotny.test', contacts: [['Jan', 'Novotný']] },
  { name: 'Cukrárna Sladký sen s.r.o.', ico: '99000114', owner: 'simona', domain: 'sladky-sen.test', contacts: [['Monika', 'Sladká']] },
  { name: 'Agentura Modrý pták s.r.o.', ico: '99000115', owner: 'ondrej', domain: 'modry-ptak.test', contacts: [['Filip', 'Holub']] },
  { name: 'Dřevostavby Javor s.r.o.', ico: '99000116', owner: 'simona', domain: 'drevostavby-javor.test', contacts: [['Ondřej', 'Javorský']] },
  { name: 'Mlékárna Údolí a.s.', ico: '99000117', owner: 'ondrej', domain: 'mlekarna-udoli.test', contacts: [['Kateřina', 'Malá'], ['Vladimír', 'Kratochvíl']] },
  { name: 'Účetní kancelář Přesně s.r.o.', ico: '99000118', owner: 'simona', domain: 'ucetni-presne.test', contacts: [['Simona', 'Přesná']] },
  { name: 'Klinika Zdravý krok s.r.o.', ico: '99000119', owner: 'marketa', domain: 'zdravy-krok.test', contacts: [['MUDr. Radka', 'Pešková']] },
  { name: 'Truhlářství Hoblík s.r.o.', ico: '99000120', owner: 'ondrej', domain: 'hoblik.test', contacts: [['Antonín', 'Hoblík']] },
  { name: 'Chladírny Sever s.r.o.', ico: '99000121', owner: 'simona', domain: 'chladirny-sever.test', contacts: [['Lukáš', 'Severa']] },
  { name: 'Školicí centrum Krok s.r.o.', ico: '99000122', owner: 'ondrej', domain: 'centrum-krok.test', contacts: [['Barbora', 'Krokova']] },
  { name: 'Zahradnictví Pivoňka s.r.o.', ico: null, owner: 'simona', domain: 'pivonka.test', contacts: [['Věra', 'Pivoňková']] },
  { name: 'Rybářství Hladina s.r.o.', ico: null, owner: 'ondrej', domain: 'hladina.test', contacts: [['Miroslav', 'Kapr']] },
]

// Duplicity pro frontu deduplikace (ADR-68, ADR-79): firma se stejným názvem po normalizaci právní formy a bez IČO,
// protože druhou aktivní firmu se stejným IČO API odmítne (ADR-55), a kontakt se stejným e-mailem v jiné velikosti písmen.
export const DUPLICATE_ACCOUNT = { name: 'Strojírny Bystřice, a. s.', owner: 'simona' as UserKey }
export const DUPLICATE_CONTACT = { first: 'Jana', last: 'Kovářová', email: 'JANA.KOVAROVA@pekarna-u-mlyna.test', phone: '+420602111222', owner: 'simona' as UserKey }

export type LeadTarget = 'new' | 'contacted' | 'qualified' | 'disqualified' | 'converted'
export type LeadSpec = {
  first: string
  last: string
  company: string
  email: string
  source: 'web' | 'eshop' | 'manual' | 'import' | 'referral'
  owner: UserKey | null
  target: LeadTarget
  reason?: string
  presales?: 'running' | 'completed'
  dealAmount?: number
}

export const LEADS: LeadSpec[] = [
  { first: 'Adam', last: 'Říha', company: 'Kavárna Zrnko s.r.o.', email: 'adam.riha@zrnko.test', source: 'web', owner: 'ondrej', target: 'new' },
  { first: 'Blanka', last: 'Vávrová', company: 'Optika Jasný zrak s.r.o.', email: 'blanka.vavrova@jasny-zrak.test', source: 'web', owner: 'simona', target: 'new' },
  { first: 'Cyril', last: 'Bartoš', company: 'Pila Habrová s.r.o.', email: 'cyril.bartos@pila-habrova.test', source: 'referral', owner: 'ondrej', target: 'new' },
  { first: 'Dana', last: 'Fialová', company: 'Květinářství Fialka s.r.o.', email: 'dana.fialova@fialka.test', source: 'eshop', owner: null, target: 'new' },
  { first: 'Emil', last: 'Kolář', company: 'Kolářství Kolo s.r.o.', email: 'emil.kolar@kolo.test', source: 'manual', owner: null, target: 'new' },
  { first: 'František', last: 'Urban', company: 'Urban Elektro s.r.o.', email: 'frantisek.urban@urban-elektro.test', source: 'import', owner: 'simona', target: 'new' },
  { first: 'Gabriela', last: 'Sýkorová', company: 'Penzion Sýkorka s.r.o.', email: 'gabriela.sykorova@sykorka.test', source: 'web', owner: 'ondrej', target: 'contacted' },
  { first: 'Hynek', last: 'Doležal', company: 'Doležal Transport s.r.o.', email: 'hynek.dolezal@dolezal-transport.test', source: 'referral', owner: 'simona', target: 'contacted' },
  { first: 'Irena', last: 'Šimková', company: 'Jazyková škola Most s.r.o.', email: 'irena.simkova@skola-most.test', source: 'web', owner: 'ondrej', target: 'contacted', presales: 'running' },
  { first: 'Jakub', last: 'Moravec', company: 'Moravec Sport s.r.o.', email: 'jakub.moravec@moravec-sport.test', source: 'eshop', owner: 'simona', target: 'contacted' },
  { first: 'Klára', last: 'Hájková', company: 'Hájek Nábytek s.r.o.', email: 'klara.hajkova@hajek-nabytek.test', source: 'manual', owner: 'ondrej', target: 'contacted' },
  { first: 'Libor', last: 'Vlček', company: 'Vlček Instalace s.r.o.', email: 'libor.vlcek@vlcek-instalace.test', source: 'referral', owner: 'ondrej', target: 'qualified' },
  { first: 'Magda', last: 'Konečná', company: 'Konečná Design s.r.o.', email: 'magda.konecna@konecna-design.test', source: 'web', owner: 'simona', target: 'qualified', presales: 'completed' },
  { first: 'Norbert', last: 'Polák', company: 'Polák Gastro s.r.o.', email: 'norbert.polak@polak-gastro.test', source: 'web', owner: 'simona', target: 'qualified' },
  { first: 'Olga', last: 'Růžičková', company: 'Salon Růže s.r.o.', email: 'olga.ruzickova@salon-ruze.test', source: 'eshop', owner: 'ondrej', target: 'disqualified', reason: 'no_longer_interested' },
  { first: 'Patrik', last: 'Staněk', company: 'Staněk a spol. s.r.o.', email: 'patrik.stanek@stanek.test', source: 'import', owner: 'simona', target: 'disqualified', reason: 'cannot_contact' },
  { first: 'Renata', last: 'Tichá', company: 'Tichá voda s.r.o.', email: 'renata.ticha@ticha-voda.test', source: 'web', owner: 'ondrej', target: 'disqualified', reason: 'wrong_segment' },
  { first: 'Stanislav', last: 'Bureš', company: 'Bureš Kovo s.r.o.', email: 'stanislav.bures@bures-kovo.test', source: 'referral', owner: 'ondrej', target: 'converted', dealAmount: 280000 },
  { first: 'Tereza', last: 'Lukášová', company: 'Lukášová Interiéry s.r.o.', email: 'tereza.lukasova@lukasova-interiery.test', source: 'web', owner: 'simona', target: 'converted', presales: 'completed', dealAmount: 410000 },
  { first: 'Viktor', last: 'Šebesta', company: 'Šebesta Auto s.r.o.', email: 'viktor.sebesta@sebesta-auto.test', source: 'manual', owner: 'simona', target: 'converted', dealAmount: 150000 },
]

// Scénáře obchodů. Fáze se procházejí postupně přes /stage, brány se plní podprocesy (ADR-49, ADR-72).
// contract nahraje smlouvu jako přílohu obchodu (ADR-51). legal spustí právní kontrolu této smlouvy, completed ji
// Lucie Právníková jako členka fronty role legal dovede přes Posouzení a Podpis mimo CRM do Dokončeno (ADR-63, ADR-144). Fáze Smlouva a pozdější
// ji vyžadují jako bránu.
export type DealSpec = {
  name: string
  account: string
  owner: UserKey
  amount: number
  // Měna z politiky allowed_currencies, bez ní CZK (ADR-181).
  currency?: string
  list?: number
  pipeline?: 'sales' | 'service'
  closeInDays: number
  // Cílový stav: fáze, podprocesy a uzavření.
  stage: string
  presales?: 'running' | 'completed'
  discount?: 'pending' | 'approved' | 'partly'
  contract?: boolean
  legal?: 'running' | 'completed'
  hold?: { days: number; reason: string }
  won?: { daysAgo: number }
  lost?: { daysAgo: number; reason: string; note: string }
}

export const DEALS: DealSpec[] = [
  { name: 'Pokladní systém pro prodejny', account: 'Pekárna U Mlýna s.r.o.', owner: 'ondrej', amount: 180000, closeInDays: 45, stage: 'Kvalifikace' },
  { name: 'Integrace výroby s ERP', account: 'Strojírny Bystřice a.s.', owner: 'ondrej', amount: 950000, closeInDays: 90, stage: 'Analýza potřeb', presales: 'running' },
  { name: 'Sledování vozového parku', account: 'Zelená Louka Logistik s.r.o.', owner: 'simona', amount: 420000, closeInDays: 30, stage: 'Nabídka', presales: 'completed' },
  { name: 'Rezervační portál hotelu', account: 'Hotel Pod Skalou s.r.o.', owner: 'simona', amount: 255000, list: 300000, closeInDays: 25, stage: 'Nabídka', presales: 'completed', discount: 'pending' },
  { name: 'Licence CAD pro konstrukci', account: 'Moravská sklárna s.r.o.', owner: 'ondrej', amount: 450000, list: 600000, closeInDays: 20, stage: 'Nabídka', presales: 'completed', discount: 'partly' },
  { name: 'Diagnostika a objednávky dílů', account: 'Autoservis Rychlík s.r.o.', owner: 'simona', amount: 170000, list: 200000, closeInDays: 15, stage: 'Vyjednávání', presales: 'completed', discount: 'approved' },
  { name: 'Zálohování a obnova dat', account: 'Datová studna s.r.o.', owner: 'ondrej', amount: 380000, closeInDays: 10, stage: 'Vyjednávání', presales: 'completed', contract: true, legal: 'running' },
  { name: 'Věrnostní program lékárny', account: 'Lékárna Na Rohu s.r.o.', owner: 'simona', amount: 95000, closeInDays: 60, stage: 'Analýza potřeb', hold: { days: 30, reason: 'Zákazník čeká na schválení rozpočtu na příští rok' } },
  { name: 'Řízení zakázek na stavbách', account: 'Stavby Horák a syn s.r.o.', owner: 'ondrej', amount: 520000, closeInDays: -5, stage: 'Vyhráno', presales: 'completed', contract: true, legal: 'completed', won: { daysAgo: 5 } },
  { name: 'Webový obchod s tiskovinami', account: 'Tiskárna Písmeno s.r.o.', owner: 'simona', amount: 140000, closeInDays: -12, stage: 'Vyhráno', presales: 'completed', contract: true, legal: 'completed', won: { daysAgo: 12 } },
  { name: 'Skladová evidence vinařství', account: 'Vinařství Na Kopci s.r.o.', owner: 'ondrej', amount: 210000, closeInDays: -8, stage: 'Prohráno', lost: { daysAgo: 8, reason: 'price', note: 'Konkurence nabídla o třetinu nižší cenu' } },
  { name: 'Portál pro obce a občany', account: 'Energie Pro Obce a.s.', owner: 'simona', amount: 1200000, closeInDays: -3, stage: 'Prohráno', lost: { daysAgo: 3, reason: 'out_sold', note: 'Zakázku získal dodavatel s referencemi z veřejné správy' } },
  { name: 'Plánování výroby', account: 'Kovovýroba Novotný s.r.o.', owner: 'marketa', amount: 330000, closeInDays: 70, stage: 'Kvalifikace' },
  { name: 'Pokladny pro pobočky', account: 'Cukrárna Sladký sen s.r.o.', owner: 'simona', amount: 75000, closeInDays: 40, stage: 'Kvalifikace' },
  { name: 'Správa klientů agentury', account: 'Agentura Modrý pták s.r.o.', owner: 'ondrej', amount: 160000, closeInDays: 50, stage: 'Analýza potřeb' },
  { name: 'Servisní podpora na rok 2027', account: 'Dřevostavby Javor s.r.o.', owner: 'simona', amount: 60000, closeInDays: 20, stage: 'Návrh', pipeline: 'service' },
  { name: 'Výrobní linka a sledování šarží', account: 'Mlékárna Údolí a.s.', owner: 'ondrej', amount: 650000, list: 1000000, closeInDays: 35, stage: 'Nabídka', presales: 'completed', discount: 'partly' },
  { name: 'Objednávky pro restaurace', account: 'Chladírny Sever s.r.o.', owner: 'simona', amount: 230000, closeInDays: 55, stage: 'Kvalifikace' },
  // Obchody v dalších měnách prvních zemí (ADR-181): zloté, libry a dolary bez přepočtu kurzem.
  { name: 'Sledování zásilek do Polska', account: 'Zelená Louka Logistik s.r.o.', owner: 'simona', amount: 85000, currency: 'PLN', closeInDays: 40, stage: 'Kvalifikace' },
  { name: 'Podpora pobočky v Londýně', account: 'Strojírny Bystřice a.s.', owner: 'ondrej', amount: 12500, currency: 'GBP', closeInDays: 30, stage: 'Analýza potřeb' },
  { name: 'Podpora zákazníků v USA', account: 'Moravská sklárna s.r.o.', owner: 'ondrej', amount: 64000, currency: 'USD', closeInDays: 65, stage: 'Kvalifikace' },
]

// Úkoly: přiřazení, termín relativně k dnešku, vazba na obchod, firmu nebo lead a cílový stav.
export type TaskSpec = { title: string; assignee: UserKey; dueInDays: number; deal?: string; account?: string; lead?: string; done?: boolean }

export const TASKS: TaskSpec[] = [
  { title: 'Poslat cenovou nabídku pokladen', assignee: 'ondrej', dueInDays: 2, deal: 'Pokladní systém pro prodejny' },
  { title: 'Domluvit workshop s výrobou', assignee: 'ondrej', dueInDays: 5, deal: 'Integrace výroby s ERP' },
  { title: 'Ověřit počet vozidel ve flotile', assignee: 'simona', dueInDays: -1, deal: 'Sledování vozového parku' },
  { title: 'Připravit referenční návštěvu', assignee: 'simona', dueInDays: 7, deal: 'Rezervační portál hotelu' },
  { title: 'Zavolat po obnovení rozpočtu', assignee: 'simona', dueInDays: 30, deal: 'Věrnostní program lékárny' },
  { title: 'Předat projekt implementaci', assignee: 'ondrej', dueInDays: -2, deal: 'Řízení zakázek na stavbách', done: true },
  { title: 'Vyhodnotit důvod prohry', assignee: 'marketa', dueInDays: -1, deal: 'Portál pro obce a občany' },
  { title: 'Roční schůzka s klientem', assignee: 'marketa', dueInDays: 14, account: 'Klinika Zdravý krok s.r.o.' },
  { title: 'Aktualizovat kontakty firmy', assignee: 'simona', dueInDays: 3, account: 'Chladírny Sever s.r.o.' },
  { title: 'První kontakt s novým leadem', assignee: 'ondrej', dueInDays: 1, lead: 'adam.riha@zrnko.test' },
  { title: 'Poslat podklady k předprodeji', assignee: 'ondrej', dueInDays: -3, lead: 'irena.simkova@skola-most.test' },
  // Lucie s rolí legal úkoly číst nesmí, její práce je právní kontrola v Ke zpracování (ADR-174).
  { title: 'Ověřit technické přílohy smlouvy', assignee: 'petr', dueInDays: 2, deal: 'Zálohování a obnova dat' },
  { title: 'Technická analýza integrace', assignee: 'petr', dueInDays: 4, deal: 'Integrace výroby s ERP' },
  { title: 'Měsíční přehled pipeline týmu', assignee: 'marketa', dueInDays: 6 },
  { title: 'Zkontrolovat nastavení pravidel slev', assignee: 'alena', dueInDays: 10 },
]

// Aktivity se zapisují k firmě a obchodu, u leadu první aktivita přepne stav na contacted (ADR-44).
export type ActivitySpec = { kind: 'call' | 'meeting' | 'note'; subject: string; snippet: string; daysAgo: number; account?: string; deal?: string; contactOf?: string }

export const ACTIVITIES: ActivitySpec[] = [
  { kind: 'call', subject: 'Úvodní hovor o pokladnách', snippet: 'Zájem o 4 pokladny, rozhodnutí do konce měsíce.', daysAgo: 6, account: 'Pekárna U Mlýna s.r.o.', deal: 'Pokladní systém pro prodejny', contactOf: 'Pekárna U Mlýna s.r.o.' },
  { kind: 'meeting', subject: 'Prohlídka výroby', snippet: 'Prošli jsme tři linky, potřebují napojení na stávající ERP.', daysAgo: 9, account: 'Strojírny Bystřice a.s.', deal: 'Integrace výroby s ERP', contactOf: 'Strojírny Bystřice a.s.' },
  { kind: 'note', subject: 'Požadavky na sledování', snippet: 'GPS jednotky mají, chybí jim přehled a reporty.', daysAgo: 4, account: 'Zelená Louka Logistik s.r.o.', deal: 'Sledování vozového parku' },
  { kind: 'call', subject: 'Jednání o slevě', snippet: 'Klient žádá slevu 15 % kvůli konkurenční nabídce.', daysAgo: 2, account: 'Hotel Pod Skalou s.r.o.', deal: 'Rezervační portál hotelu', contactOf: 'Hotel Pod Skalou s.r.o.' },
  { kind: 'meeting', subject: 'Prezentace licencí CAD', snippet: 'Konstrukce chce 12 licencí, nákup tlačí na cenu.', daysAgo: 7, account: 'Moravská sklárna s.r.o.', deal: 'Licence CAD pro konstrukci' },
  { kind: 'call', subject: 'Potvrzení rozsahu zálohování', snippet: 'Rozsah 40 TB, obnova do 4 hodin.', daysAgo: 3, account: 'Datová studna s.r.o.', deal: 'Zálohování a obnova dat', contactOf: 'Datová studna s.r.o.' },
  { kind: 'note', subject: 'Pozastavení kvůli rozpočtu', snippet: 'Lékárna má rozpočet schválený až v lednu.', daysAgo: 5, account: 'Lékárna Na Rohu s.r.o.', deal: 'Věrnostní program lékárny' },
  { kind: 'meeting', subject: 'Podpis smlouvy', snippet: 'Smlouva podepsána, start projektu za dva týdny.', daysAgo: 5, account: 'Stavby Horák a syn s.r.o.', deal: 'Řízení zakázek na stavbách' },
  { kind: 'call', subject: 'Oznámení výsledku výběru', snippet: 'Vybrali levnější řešení bez napojení na účetnictví.', daysAgo: 8, account: 'Vinařství Na Kopci s.r.o.', deal: 'Skladová evidence vinařství' },
  { kind: 'call', subject: 'Kontrolní hovor po roce', snippet: 'Spokojenost se službou, zvažují rozšíření.', daysAgo: 11, account: 'Klinika Zdravý krok s.r.o.', contactOf: 'Klinika Zdravý krok s.r.o.' },
  { kind: 'note', subject: 'Interní poznámka k firmě', snippet: 'Platí faktury se zpožděním, hlídat splatnost.', daysAgo: 13, account: 'Chladírny Sever s.r.o.' },
  { kind: 'meeting', subject: 'Workshop sledování šarží', snippet: 'Šarže musí jít dohledat až k dodavateli mléka.', daysAgo: 6, account: 'Mlékárna Údolí a.s.', deal: 'Výrobní linka a sledování šarží', contactOf: 'Mlékárna Údolí a.s.' },
]
