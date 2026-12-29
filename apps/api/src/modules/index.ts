import { createPortResolver, type ModuleDefinition } from '../platform/modules.js'
import type { ObjectStorage } from '../platform/storage.js'
import type { ShippedMessages } from '../platform/messages.js'
import { createI18nModule } from './i18n/index.js'
import { auditModule } from './audit/index.js'
import { createAttachmentsModule } from './attachments/index.js'
import { coreModule } from './core/index.js'
import { createOrgModule } from './org/index.js'
import { createSettingsModule } from './settings/index.js'
import { createLeadsModule } from './leads/index.js'
import { createDealsModule } from './deals/index.js'
import { createProcessesModule } from './processes/index.js'
import { tasksModule } from './tasks/index.js'
import { accessModule } from './access/index.js'
import { createActivitiesModule } from './activities/index.js'
import { dedupeModule } from './dedupe/index.js'
import { createPrivacyModule } from './privacy/index.js'
import { createSearchModule } from './search/index.js'
import { viewsModule } from './views/index.js'
import { notificationsModule } from './notifications/index.js'
import { createInboundModule } from './inbound/index.js'
import { createImportModule } from './import/index.js'
import { createFxModule } from './fx/index.js'
import { createReportsModule } from './reports/index.js'
import { createConfigModule } from './config/index.js'
import { createIntegrationsModule } from './integrations/index.js'
import { createWebhooksModule } from './webhooks/index.js'
import { createMarketingModule } from './marketing/index.js'
import type { SecretBox } from '../platform/secret-box.js'
import type { Resolver, TransportRequest, TransportResponse } from '../platform/webhook-target.js'
import type { ReportLookup } from '../platform/reports.js'
import { integrationClientsPort } from '../platform/integration-clients.js'
import type { ConfigPackageDeps } from '../platform/config-package.js'
import { PLATFORM_ANONYMIZATION } from '../platform/anonymize.js'
import { inboundStorePort, type InboundSource } from '../platform/inbound.js'
import { erasurePlan, type ErasureJournalDeps } from '../platform/erasure.js'
import { policyStorePort } from '../platform/policies.js'
import { teamMembershipPort } from '../platform/permissions.js'
import { currencyConversionPort } from '../platform/reports.js'
import type { DocusignConfig, FxConfig, ImportConfig, MarketingConfig } from '../platform/config.js'
import type { RecordFieldCatalog } from '../platform/contract.js'
import type { OutboundGateway } from '../platform/outbound.js'

// Registr modulů (ADR-33). Nový modul se přidá sem a do migrací pod svým id.
export const platformModule: ModuleDefinition = {
  id: 'platform',
  category: 'platform',
  dependsOn: [],
  migrations: 'platform',
  ports: [policyStorePort, teamMembershipPort, inboundStorePort, currencyConversionPort, integrationClientsPort],
  personalData: false,
  erasurePhase: null,
  anonymization: PLATFORM_ANONYMIZATION,
  operations: {},
}

// inbound nahrazuje výchozí ověřovače, které odmítají vše. Používá se v testech a pro konektory (ADR-141).
// erasureJournal dostane jen modul soukromí, ostatní moduly k deníku výmazů přístup nemají (ADR-148).
// import nese zapnuté zdroje importu a jejich tokeny z konfigurace nasazení (ADR-143), bez něj není zapnutý žádný zdroj.
// docusign určuje, zda je v nasazení zapnutý konektor DocuSign. Bez něj podprocesy nepřijmou fázi podpisu (ADR-144).
export type ModuleDeps = {
  storage: ObjectStorage
  erasureJournal: ErasureJournalDeps
  messages: ShippedMessages
  inbound?: InboundSource[]
  import?: ImportConfig
  docusign?: Pick<DocusignConfig, 'enabled'>
  // Brána odchozích volání pro konektory (ADR-163). Bez ní nejde zapnout zdroj importu a konektor kurzů nestahuje.
  outbound?: OutboundGateway
  // Adresa kurzovního lístku ČNB pro konektor kurzů (ADR-177). Bez ní a bez brány úlohy konektoru skončí chybou.
  fx?: FxConfig
  // Hodiny konektoru kurzů, jen pro testy času vyhlášení ČNB.
  fxNow?: () => number
  // Standardní pole entit z x-record-fields pro přehled porušení pravidel ve zkušebním běhu importu (ADR-204).
  recordFields?: RecordFieldCatalog
  // Schéma balíčku konfigurace, verze kontraktu a název prostředí pro export a import konfigurace (ADR-211).
  // Bez něj modul config každý balíček odmítne.
  configPackage?: ConfigPackageDeps
  // Konektor marketing pro stav souhlasů (ADR-237). Volá Marketing přes bránu outbound. Bez konfigurace vrací 503.
  marketing?: MarketingConfig
  // Odchozí webhooky (ADR-218): klíče tajemství ze správce klíčů a v testech náhrada transportu, překladu DNS a hodin.
  // Doručení jde přes bránu outbound. Bez klíčů modul odběr nezaloží a bez brány nedoručí.
  webhooks?: {
    secretBox: SecretBox | null
    transport?: (req: TransportRequest) => Promise<TransportResponse>
    resolve?: Resolver
    random?: () => number
    now?: () => number
    metrics?: { webhookAttempt(result: string): void }
  }
}

export function createModules(deps: ModuleDeps): ModuleDefinition[] {
  const ports = createPortResolver()
  const domain = [
    platformModule,
    auditModule,
    createI18nModule(deps.messages),
    createSettingsModule(ports),
    createOrgModule(ports),
    coreModule,
    createDealsModule(ports),
    createLeadsModule(ports),
    createProcessesModule(ports, { signatureAvailable: deps.docusign?.enabled ?? false }),
    tasksModule,
    accessModule,
    createActivitiesModule(ports),
    dedupeModule,
    createAttachmentsModule(deps.storage),
    viewsModule,
    notificationsModule,
    createInboundModule(deps.inbound),
    createImportModule(deps.import, deps.outbound, deps.recordFields ?? null),
    createFxModule({ ...(deps.fx ? { config: deps.fx } : {}), ...(deps.outbound ? { outbound: deps.outbound } : {}), ...(deps.fxNow ? { now: deps.fxNow } : {}) }),
    createIntegrationsModule(),
    createMarketingModule({ config: deps.marketing ?? { enabled: false }, outbound: deps.outbound ?? null }),
  ]
  // Hledání spojí poskytovatele modulů (ADR-112), reporty zdroje entit a popisky (ADR-183). Modul soukromí řídí fáze výmazu podle registru ostatních modulů (ADR-67).
  const withReports = [...domain, createSearchModule(domain), createReportsModule(domain, ports), createPrivacyModule(erasurePlan(domain), deps.erasureJournal, ports)]
  // Balíček konfigurace skládá druhy položek modulů, které konfiguraci vlastní (ADR-211).
  // Webhooky ověřují rozsah dat klienta popisky záznamů modulů, které data vlastní (ADR-219).
  // Aktivita má rozsah dat podle autora jen pro webhooky, do reportů ani vlastních polí se nepřidává (ADR-236).
  const lookups = new Map<string, ReportLookup>(domain.flatMap((m) => [...(m.reportLookups ?? []), ...(m.webhookLookups ?? [])].map((l) => [l.kind, l] as const)))
  const webhooks = createWebhooksModule({ ports, lookups, secretBox: null, outbound: deps.outbound ?? null, ...deps.webhooks })
  const all = [...withReports, webhooks, createConfigModule([...withReports, webhooks], deps.configPackage ?? null)]
  // Porty se rozlišují zpožděně z vazeb celého registru (ADR-139).
  ports.fill(all)
  return all
}

// Úložiště pro nástroje, které moduly jen registrují, například migrace.
export const noStorage: ObjectStorage = {
  presignPut: () => Promise.reject(new Error('Úložiště není nakonfigurované')),
  presignGet: () => Promise.reject(new Error('Úložiště není nakonfigurované')),
  head: () => Promise.reject(new Error('Úložiště není nakonfigurované')),
  copy: () => Promise.reject(new Error('Úložiště není nakonfigurované')),
  getText: () => Promise.reject(new Error('Úložiště není nakonfigurované')),
  list: () => Promise.reject(new Error('Úložiště není nakonfigurované')),
  delete: () => Promise.reject(new Error('Úložiště není nakonfigurované')),
}

// Deník výmazů pro nástroje, které moduly jen registrují (migrace, replay-cli). Zápis, čtení i převod selžou.
const noJournalError = () => new Error('Deník výmazů není nakonfigurovaný')
export const noErasureJournal: ErasureJournalDeps = {
  writer: { head: () => Promise.reject(noJournalError()), put: () => Promise.reject(noJournalError()) },
  legacy: { list: () => Promise.reject(noJournalError()), get: () => Promise.reject(noJournalError()), delete: () => Promise.reject(noJournalError()) },
  validate: () => {
    throw noJournalError()
  },
}

// Texty pro nástroje, které moduly jen registrují. Aplikace načte balíčky z nasazení (ADR-108).
export const noMessages: ShippedMessages = { source: 'cs-CZ', bundles: new Map([['cs-CZ', {}]]) }

export const modules = createModules({ storage: noStorage, erasureJournal: noErasureJournal, messages: noMessages })
