import { replayById, type ModuleDefinition } from '../../platform/modules.js'
import { IMPORT_SOURCE_NAMES, type ImportConfig } from '../../platform/config.js'
import { etag } from '../../platform/http.js'
import { msg, ProblemError, problems } from '../../platform/problem.js'
import { hubspotAdapter } from './adapters/hubspot.js'
import { salesforceAdapter } from './adapters/salesforce.js'
import { SourceError, type ImportAdapter, type SourceCatalog } from './adapters/types.js'
import { contactOrigins } from '../core/index.js'
import { leadOrigins } from '../leads/index.js'
import { loadMapping, replaceMapping, toMapping } from './mapping.js'
import { createRunOperations } from './runs.js'
import { importRunnerJob } from './pipeline.js'
import type { OutboundGateway } from '../../platform/outbound.js'
import type { RecordFieldCatalog } from '../../platform/contract.js'

export const NO_IMPORT: ImportConfig = { enabled: [], sources: {}, timeBudgetSeconds: 60, requestTimeoutMs: 20000 }

// Modul import (ADR-143, ADR-146, ADR-147). Konektor, který převádí data z jiných CRM přes adaptéry zdrojů. Zapisuje jen
// přes veřejné funkce doménových modulů, nikdy do jejich tabulek (ADR-139). Kill switch modul zastaví bez nasazení (ADR-137).
// Adaptéry zapnutých zdrojů. Token je jen v paměti procesu, do odpovědí, logů ani databáze se nedostane (ADR-30).
// Adaptéry volají zdroj jen přes bránu odchozích volání platformy (ADR-163). Zapnutý zdroj bez brány zastaví start.
export function importAdapters(config: ImportConfig, outbound?: OutboundGateway): Map<string, ImportAdapter> {
  const out = new Map<string, ImportAdapter>()
  if (config.enabled.length && !outbound) throw new Error('Zapnuté zdroje importu potřebují bránu odchozích volání')
  const hubspot = config.sources.hubspot
  if (config.enabled.includes('hubspot') && hubspot) out.set('hubspot', hubspotAdapter({ ...hubspot, requestTimeoutMs: config.requestTimeoutMs, outbound: outbound! }))
  const salesforce = config.sources.salesforce
  if (config.enabled.includes('salesforce') && salesforce) out.set('salesforce', salesforceAdapter({ ...salesforce, requestTimeoutMs: config.requestTimeoutMs, outbound: outbound! }))
  return out
}

// Chyba zdroje jako 502 s kódem bez textu odpovědi zdroje (ADR-142).
export function sourceProblem(e: SourceError) {
  return new ProblemError(502, 'connector-unavailable', msg('api.import.zdroj_odmitl', { code: e.code }))
}

function toCatalog(source: string, c: SourceCatalog) {
  const pipelines = (list: SourceCatalog['dealPipelines']) => list.map((p) => ({ id: p.id, label: p.label, archived: p.archived, stages: p.stages.map((s) => ({ ...s })) }))
  const empty = { accounts: [], contacts: [], leads: [], deals: [] }
  return { source, account_id: c.accountId, currency: c.currency, deal_pipelines: pipelines(c.dealPipelines), lead_pipelines: pipelines(c.leadPipelines), owners: c.owners.map((o) => ({ ...o })), properties: c.properties ?? empty }
}

export function createImportModule(config: ImportConfig = NO_IMPORT, outbound?: OutboundGateway, recordFields: RecordFieldCatalog | null = null): ModuleDefinition {
  const enabled = () => config.enabled as string[]
  const adapters = importAdapters(config, outbound)
  return {
    id: 'import',
    category: 'connector',
    dependsOn: ['platform', 'settings', 'core', 'leads', 'deals', 'activities', 'tasks', 'dedupe'],
    migrations: 'import',
    // Problémy běhů nesou id osoby ve zdroji, proto fáze výmazu před vlastníky subjektu (ADR-67, ADR-107).
    personalData: true,
    erasurePhase: 2,
    // Klasifikace sloupců pro anonymizaci kopie databáze v sandboxu (ADR-213).
    anonymization: {
      personal: {},
      safe: [
        'import.lead_conversions.account_id',
        'import.lead_conversions.contact_id',
        'import.lead_conversions.deal_id',
        'import.lead_conversions.lead_id',
        'import.lead_conversions.system',
        'import.mappings.document',
        'import.mappings.source',
        'import.run_issues.code',
        'import.run_issues.field',
        'import.run_issues.object',
        'import.run_issues.severity',
        'import.run_issues.source_id',
        'import.run_issues.source_object',
        'import.run_planned.source_id',
        'import.run_planned.source_object',
        'import.runs.counts',
        'import.runs.current_object',
        'import.runs.cursor',
        'import.runs.default_phone_prefix',
        'import.runs.error_code',
        'import.runs.mapping',
        'import.runs.mode',
        'import.runs.rule_violations',
        'import.runs.scope',
        'import.runs.source',
        'import.runs.source_account_id',
        'import.runs.status',
        'import.runs.stop_reason',
      ],
    },
    // Smažou se problémy, plánované záznamy a odkazy převedených leadů s id zahrnutých kontaktů a leadů ve zdroji (C7).
    // Původ na kontaktu a leadu zůstává, aby další běh osobu ze zdroje znovu nezaložil (zadání C6, R3). Opakování nic nezmění.
    async erase(tx, scope) {
      const origins = [...(await contactOrigins(tx, scope.contactIds)), ...(await leadOrigins(tx, scope.leadIds))]
      let issues = 0
      for (const o of origins) {
        const r = await tx.deleteFrom('import.run_issues').where('source_object', '=', o.object).where('source_id', '=', o.id).executeTakeFirst()
        issues += Number(r.numDeletedRows)
        await tx.deleteFrom('import.run_planned').where('source_object', '=', o.object).where('source_id', '=', o.id).execute()
        await tx.deleteFrom('import.lead_conversions').where('system', '=', o.system).where((eb) => eb.or([eb('contact_id', '=', o.id), eb('lead_id', '=', o.id)])).execute()
      }
      return { import_issues: issues }
    },
    // Pracovník běhů s vlastními transakcemi pod lease. Kill switch modulu ho zastaví, běh pak čeká ve stavu running (ADR-137).
    // Katalog polí záznamu z kontraktu potřebuje přehled porušení validačních pravidel ve zkušebním běhu (ADR-204).
    jobs: [importRunnerJob(adapters, config, recordFields)],
    // Opakování se stejným Idempotency-Key vrátí aktuální stav běhu (ADR-142).
    replays: { createImportRun: replayById('getImportRun'), cancelImportRun: replayById('getImportRun') },
    operations: {
      async listImportSources(ctx) {
        const items = []
        for (const source of IMPORT_SOURCE_NAMES) {
          const mapping = await loadMapping(ctx.db, source)
          items.push({ source, enabled: config.enabled.includes(source), configured: !!config.sources[source], mapping_version: mapping.version })
        }
        return { status: 200, body: { items } }
      },
      // Katalog se čte živě a nic se z něj neukládá (ADR-143). Volání zdroje běží mimo transakci, operace je GET.
      // Na odpověď čeká admin, proto pool realtime: brána čeká na limit zdroje nejvýš 2 s, jinak 503 upstream-throttled.
      async getImportSourceCatalog(ctx) {
        const adapter = adapters.get(ctx.params.source)
        if (!adapter) throw problems.conflict(msg('api.import.zdroj_neni_zapnuty'))
        try {
          return { status: 200, body: toCatalog(ctx.params.source, await adapter.catalog(AbortSignal.timeout(config.requestTimeoutMs * 4), { pool: 'realtime', properties: true })) }
        } catch (e) {
          if (e instanceof SourceError) throw sourceProblem(e)
          throw e
        }
      },
      async getImportMapping(ctx) {
        const mapping = await loadMapping(ctx.db, ctx.params.source)
        return { status: 200, body: toMapping(ctx.params.source, mapping), headers: { ETag: etag(mapping.version) } }
      },
      replaceImportMapping: (ctx) => replaceMapping(ctx, ctx.params.source),
      ...createRunOperations(enabled),
    },
  }
}
