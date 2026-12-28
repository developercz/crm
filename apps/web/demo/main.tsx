import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from '../src/app/App'
import { fakeApi } from '../test/fakeApi'
import { rateLimited } from '../test/problem'
import { sampleReports } from '../test/fakeReports'
import '../src/styles/base.css'

// Ukázkový režim jen pro vývojový server (pnpm --filter @crm/web demo). UI běží nad testovacím API v paměti,
// bez přihlášení a bez backendu. Do produkčního buildu se nedostane, ten staví jen index.html.
const PERMISSIONS = [
  'crm:accounts:read', 'crm:accounts:write', 'crm:contacts:read', 'crm:contacts:write', 'crm:leads:read', 'crm:leads:write', 'crm:leads:reopen',
  'crm:deals:read', 'crm:deals:write', 'crm:deals:reopen', 'crm:processes:read', 'crm:processes:write', 'crm:processes:manage',
  'crm:attachments:read', 'crm:attachments:write', 'crm:activities:read', 'crm:activities:write', 'crm:tasks:read', 'crm:tasks:write', 'crm:settings:admin', 'crm:settings:fields', 'crm:users:read', 'crm:audit:read',
  'crm:privacy:request', 'crm:privacy:approve', 'crm:reports:read', 'crm:reports:write', 'crm:reports:share', 'crm:reports:export',
  // Historie změn vlastních polí bez hodnot osobních údajů a fronta duplicit se sloučením vlastních polí (ADR-205, ADR-207).
  'crm:custom_fields:history', 'crm:dedupe:decide',
  // Konfigurace mezi prostředími: stažení a nahrání balíčku (ADR-211).
  'crm:settings:config_export', 'crm:settings:config_import',
  // Integrační klienti a odběry webhooků (ADR-214, ADR-217).
  'crm:integrations:manage',
]
const params = new URLSearchParams(window.location.search)
// Úvodní stránku určí aplikace podle oprávnění, Jana začíná ve Firmách a posuzovatelka v Ke zpracování (ADR-174).
const start = params.get('path') ?? '/'
// Upozornění na nového držitele citlivého oprávnění s odkazem do auditu (ADR-165).
const NOTIFICATIONS = [
  { id: '99000000-0000-4000-8000-000000000010', kind: 'sensitive_access_granted' as const, entity_type: 'user' as const, entity_id: '00000000-0000-4000-8000-000000000002', details: {}, created_at: '2026-12-04T07:00:00Z', read_at: null },
]
// Parametr as=legal přihlásí posuzovatelku smluv Lucii s rolí legal a oprávněními role podle katalogu kontraktu.
// Úkol právní kontroly najde ve frontě role legal a obchod i smlouvu vidí jen po dobu kontroly (ADR-99, ADR-174).
const legal = params.get('as') === 'legal'
// Výchozí politika allowed_currencies má jen CZK a EUR. Ukázka má obchody v PLN, GBP a USD a pravidlo slevy s prahy pro všech
// pět měn, proto politiku nastaví explicitně (ADR-181).
const DEMO_CURRENCIES = ['CZK', 'EUR', 'PLN', 'GBP', 'USD']
// Firmu 06 vlastní kolega, obchod u ní Jana. Report s filtrem přes firmu tak ukáže rozsah dat odkazované entity (ADR-187).
const { api, imports, fx, failNext, reports, OTHER } = legal
  ? fakeApi({ as: 'legal', blobDownloads: true })
  : fakeApi({ permissions: PERMISSIONS, notifications: NOTIFICATIONS, blobDownloads: true, currencyDeals: true, allowedCurrencies: DEMO_CURRENCIES, foreignAccount: true })
// Test v prohlížeči ověří hlášku a zakázanou akci po odpovědi 429 (ADR-163). Parametr limit429 nese metodu a cestu,
// například POST /v1/tasks, a retry_after počet sekund. Další požadavek na stejnou cestu už projde.
const limited = params.get('limit429')
if (limited) {
  const seconds = Number(params.get('retry_after') ?? '3')
  failNext.set(limited, rateLimited(seconds))
}
// Uložený report firmy pro ukázku spuštění (R3). Vytvořil ho kolega, Jana ho spustí ve svém rozsahu dat (ADR-185).
reports.reports.push({
  id: 'a2000000-0000-4000-8000-000000000101',
  name: 'Otevřené obchody aktivních firem podle fáze',
  name_translations: {},
  description: 'Počet a součet částek otevřených obchodů u aktivních firem, přepočteno do měny subjektu.',
  visibility: 'company',
  team_id: null,
  definition: {
    entity: 'deal',
    kind: 'summary',
    filters: [{ field: 'status', operator: 'eq', value: 'open' }, { field: 'account_id', ref_field: 'status', operator: 'eq', value: 'active' }],
    groupings: [{ field: 'stage_id' }],
    aggregates: [{ function: 'count' }, { function: 'sum', field: 'amount' }],
    currency_mode: 'legal_entity',
  },
  created_by: OTHER,
  owner_id: OTHER,
  status: 'active',
  version: 1,
  created_at: '2026-12-20T09:00:00Z',
  updated_at: '2026-12-20T09:00:00Z',
})
// Vzorové firemní reporty s grafy a dashboard Přehled obchodu (R4, ADR-189, ADR-190).
const samples = sampleReports(OTHER)
reports.reports.push(...samples.reports)
reports.dashboards.push(...samples.dashboards)
// Pracovník běhů importu jako na serveru: každou sekundu posune čekající a běžící běhy (ADR-143).
setInterval(imports.advance, 1000)
// Pracovník ručních stažení kurzů jako úloha fx.fetches na serveru (ADR-177).
setInterval(fx.advance, 1000)

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App api={api} logout={() => window.location.reload()} initialPath={start} />
  </StrictMode>,
)
