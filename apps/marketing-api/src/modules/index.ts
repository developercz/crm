import type { Contract } from '../platform/contract.js'
import type { TenantKeys } from '../platform/crypto.js'
import type { Db } from '../platform/db.js'
import type { Localization } from '../platform/i18n.js'
import type { Journals } from '../platform/journal.js'
import type { Metrics } from '../platform/metrics.js'
import { moduleOrder, type Job, type ModuleDefinition } from '../platform/modules.js'
import { platformRetention, retentionJob, type RetentionTarget } from '../platform/retention.js'
import type { PolicyReader } from '../platform/policies.js'
import type { QuotaBackend } from '../platform/quota.js'
import { audienceModule, type AudiencePort } from './audience/index.js'
import { auditModule } from './audit/index.js'
import { consentModule, type ConsentPort } from './consent/index.js'
import type { CrmClient } from './crm_connector/client.js'
import { crmConnectorModule } from './crm_connector/index.js'
import { deliveryModule, type DeliveryPort } from './delivery/index.js'
import type { EmailTransport } from './delivery/transport.js'
import { formsModule, formsPort } from './forms/index.js'
import { privacyModule, type PrivacyPort } from './privacy/index.js'
import { settingsModule } from './settings/index.js'
import { tenantsModule } from './tenants/index.js'
import { templatesModule, type TemplatesPort } from './templates/index.js'
import { segmentsModule, type SegmentsPort } from './segments/index.js'
import { campaignsModule } from './campaigns/index.js'
import { scoringModule, type ScoringPort } from './scoring/index.js'
import { sequencesModule, type SequencesPort } from './sequences/index.js'
import { trackingModule, type TrackingPort } from './tracking/index.js'
import type { Senders } from '../platform/config.js'
import type { SendRates } from './delivery/rates.js'

// Registr modulů Marketingu (ADR-33, ADR-240). Moduly se skládají v pořadí závislostí a dostávají porty modulů,
// na kterých závisí. Do cizího schématu modul nepřistupuje, hlídá to architektonický test.

export type ModuleDeps = {
  db: Db
  contract: Contract
  policies: PolicyReader
  localization: Localization
  keys: TenantKeys
  journals: Journals
  quota: QuotaBackend
  metrics: Metrics | null
  transport: EmailTransport
  publicBaseUrl: string
  senders: Map<string, Senders>
  providerWebhookSecrets: Map<string, string[]>
  crm: Map<string, { client: CrmClient; webhookSecrets: string[] }>
  rates: SendRates
  dispatch?: { concurrency?: number; budgetMs?: number; batch?: number }
  // Velikost dávky plánovače kroků řad v jednom průchodu (ADR-300).
  sequenceSteps?: { batch?: number }
  log?: (message: string, fields?: Record<string, unknown>) => void
}

// retention jsou úložiště s uchováním z platformy a modulů, jobs úlohy modulů a úklid platform.retention (ADR-328).
export type Registry = { modules: ModuleDefinition[]; retention: RetentionTarget[]; jobs: Job[]; ports: { audience: AudiencePort; consent: ConsentPort; delivery: DeliveryPort; privacy: PrivacyPort; templates: TemplatesPort; segments: SegmentsPort; tracking: TrackingPort; sequences: SequencesPort; scoring: ScoringPort }; dispatchOnce: (budgetMs?: number) => Promise<number> }

export function createModules(deps: ModuleDeps): Registry {
  const tenants = tenantsModule({ localization: deps.localization })
  const settings = settingsModule({ contract: deps.contract, policies: deps.policies })
  const audience = audienceModule()
  const delivery = deliveryModule({ db: deps.db, keys: deps.keys, transport: deps.transport, localization: deps.localization, policies: deps.policies, publicBaseUrl: deps.publicBaseUrl, senders: deps.senders, providerWebhookSecrets: deps.providerWebhookSecrets, metrics: deps.metrics, audience: audience.port, tenants: tenants.port, rates: deps.rates, ...(deps.dispatch ? { dispatch: deps.dispatch } : {}), ...(deps.log ? { log: deps.log } : {}) })
  const consent = consentModule({ publicBaseUrl: deps.publicBaseUrl, db: deps.db, keys: deps.keys, journals: deps.journals, policies: deps.policies, localization: deps.localization, quota: deps.quota, metrics: deps.metrics, audience: audience.port, delivery: delivery.port, tenants: tenants.port })
  // Souhlas s účelem ověřuje doručení přes port consent těsně před odesláním obchodního sdělení (ADR-277).
  delivery.port.useConsentGate(consent.port.mayReceive)
  const forms = formsModule({ db: deps.db, keys: deps.keys, policies: deps.policies, localization: deps.localization, quota: deps.quota, metrics: deps.metrics, publicBaseUrl: deps.publicBaseUrl, audience: audience.port, consent: consent.port, delivery: delivery.port, settings: settings.port, tenants: tenants.port })
  const templates = templatesModule({ db: deps.db, keys: deps.keys, policies: deps.policies, localization: deps.localization, metrics: deps.metrics, publicBaseUrl: deps.publicBaseUrl, senders: deps.senders, audience: audience.port, delivery: delivery.port, settings: settings.port, tenants: tenants.port })
  const segments = segmentsModule({ policies: deps.policies, quota: deps.quota, audience: audience.port, consent: consent.port, delivery: delivery.port, tenants: tenants.port })
  // Měření se souhlasem (ADR-292 až ADR-297): pole zapojení registruje do segmentů, odvolání souhlasu sleduje přes port consent.
  const tracking = trackingModule({ db: deps.db, keys: deps.keys, policies: deps.policies, localization: deps.localization, quota: deps.quota, metrics: deps.metrics, publicBaseUrl: deps.publicBaseUrl, consent: consent.port, segments: segments.port, ...(deps.log ? { log: deps.log } : {}) })
  const privacy = privacyModule({ db: deps.db, journals: deps.journals, policies: deps.policies, metrics: deps.metrics, audience: audience.port, consent: consent.port, delivery: delivery.port, tracking: tracking.port })
  // Skórování a předání do CRM (ADR-310 až ADR-315). Body z měření bere přes port tracking, pole registruje do segmentů.
  const scoring = scoringModule({ db: deps.db, policies: deps.policies, metrics: deps.metrics, audience: audience.port, consent: consent.port, forms: formsPort, segments: segments.port, tenants: tenants.port, tracking: tracking.port, ...(deps.log ? { log: deps.log } : {}) })
  // Jediný engine řad (ADR-228, ADR-300). Konektor CRM mu registruje akce v CRM a posílá signály, doména na něm nezávisí.
  const sequences = sequencesModule({ db: deps.db, policies: deps.policies, metrics: deps.metrics, senders: deps.senders, audience: audience.port, consent: consent.port, delivery: delivery.port, forms: formsPort, scoring: scoring.port, segments: segments.port, settings: settings.port, templates: templates.port, tenants: tenants.port, tracking: tracking.port, ...(deps.sequenceSteps ? { steps: deps.sequenceSteps } : {}), ...(deps.log ? { log: deps.log } : {}) })
  const crm = crmConnectorModule({ db: deps.db, keys: deps.keys, policies: deps.policies, metrics: deps.metrics, connections: deps.crm, audience: audience.port, privacy: privacy.port, tenants: tenants.port, sequences: sequences.port, scoring: scoring.port })
  const campaigns = campaignsModule({ db: deps.db, policies: deps.policies, metrics: deps.metrics, senders: deps.senders, audience: audience.port, consent: consent.port, delivery: delivery.port, segments: segments.port, settings: settings.port, templates: templates.port, tenants: tenants.port, tracking: tracking.port })
  const modules = [tenants.module, settings.module, auditModule(), audience.module, delivery.module, consent.module, forms, templates.module, segments.module, tracking.module, privacy.module, scoring.module, sequences.module, crm, campaigns.module]
  const order = moduleOrder(modules)
  const ordered = order.map((id) => modules.find((m) => m.id === id)!)
  const retention = [...platformRetention(deps.policies), ...ordered.flatMap((m) => m.retention ?? [])]
  const jobs = [...ordered.flatMap((m) => m.jobs ?? []), retentionJob({ db: deps.db, targets: retention, metrics: deps.metrics })]
  return { modules: ordered, retention, jobs, ports: { audience: audience.port, consent: consent.port, delivery: delivery.port, privacy: privacy.port, templates: templates.port, segments: segments.port, tracking: tracking.port, sequences: sequences.port, scoring: scoring.port }, dispatchOnce: delivery.dispatchOnce }
}

// Jména modulů v pořadí migrací. Nezávisí na konfiguraci, aby je mohl číst nástroj migrací bez tajemství.
// Měření (tracking) stojí před výmazem, protože výmaz maže i události měření přes jeho port (ADR-295). Migrace segmentů,
// výmazu a konektoru na sobě nezávisí, proto změna pořadí nemění výsledné schéma.
// Řady (sequences) stojí před konektorem, protože konektor jim registruje akce v CRM a signály (ADR-306).
// Skórování (scoring) stojí před řadami i konektorem, oba na něm závisí (krok skóre, akce a signály CRM, ADR-318).
export const MODULE_IDS = ['tenants', 'settings', 'audit', 'audience', 'delivery', 'consent', 'forms', 'templates', 'segments', 'tracking', 'privacy', 'scoring', 'sequences', 'crm_connector', 'campaigns']
