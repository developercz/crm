import type { ModuleDefinition } from '../../platform/modules.js'
import { IMPORT_SOURCE_NAMES, type ImportConfig } from '../../platform/config.js'
import { etag } from '../../platform/http.js'
import { contactOrigins } from '../core/index.js'
import { leadOrigins } from '../leads/index.js'
import { loadMapping, replaceMapping, toMapping } from './mapping.js'
import { createRunOperations } from './runs.js'

export const NO_IMPORT: ImportConfig = { enabled: [], sources: {}, rateReserve: 10, timeBudgetSeconds: 60, requestTimeoutMs: 20000 }

// Modul import (ADR-143, ADR-146, ADR-147). Konektor, který převádí data z jiných CRM přes adaptéry zdrojů. Zapisuje jen
// přes veřejné funkce doménových modulů, nikdy do jejich tabulek (ADR-139). Kill switch modul zastaví bez nasazení (ADR-137).
export function createImportModule(config: ImportConfig = NO_IMPORT): ModuleDefinition {
  const enabled = () => config.enabled as string[]
  return {
    id: 'import',
    category: 'connector',
    dependsOn: ['platform', 'settings', 'core', 'leads', 'deals', 'activities', 'tasks', 'dedupe'],
    migrations: 'import',
    // Problémy běhů nesou id osoby ve zdroji, proto fáze výmazu před vlastníky subjektu (ADR-67, ADR-107).
    personalData: true,
    erasurePhase: 2,
    // Smažou se problémy a plánované záznamy s id zahrnutých kontaktů a leadů ve zdroji. Původ na kontaktu a leadu zůstává,
    // aby další běh osobu ze zdroje znovu nezaložil (zadání C6, R3). Opakování nic nezmění.
    async erase(tx, scope) {
      const origins = [...(await contactOrigins(tx, scope.contactIds)), ...(await leadOrigins(tx, scope.leadIds))]
      let issues = 0
      for (const o of origins) {
        const r = await tx.deleteFrom('import.run_issues').where('source_object', '=', o.object).where('source_id', '=', o.id).executeTakeFirst()
        issues += Number(r.numDeletedRows)
        await tx.deleteFrom('import.run_planned').where('source_object', '=', o.object).where('source_id', '=', o.id).execute()
      }
      return { import_issues: issues }
    },
    operations: {
      async listImportSources(ctx) {
        const items = []
        for (const source of IMPORT_SOURCE_NAMES) {
          const mapping = await loadMapping(ctx.db, source)
          items.push({ source, enabled: config.enabled.includes(source), configured: !!config.sources[source], mapping_version: mapping.version })
        }
        return { status: 200, body: { items } }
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
