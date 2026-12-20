import type { ModuleDefinition } from '../../platform/modules.js'
import { msg, problems } from '../../platform/problem.js'
import { SEARCH_TYPES, searchQuery, type SearchProvider } from '../../platform/search.js'

const MIN_TERM_LENGTH = 2

// Globální hledání (ADR-112). Poskytovatele dodávají moduly v registru, tento modul je spojí do skupin podle typu.
// Skupina typu bez oprávnění ke čtení chybí. Rozsah dat platí pro všechny skupiny stejně (ADR-28).
// Skupina modulu vypnutého kill switchem chybí také, jinak by hledání dál vracelo data vypnutého modulu (ADR-137).
export function createSearchModule(modules: ModuleDefinition[]): ModuleDefinition {
  const providers = new Map<string, SearchProvider & { module: string }>()
  const sources: string[] = []
  for (const m of modules) {
    for (const p of m.search ?? []) {
      providers.set(p.type, { ...p, module: m.id })
      if (!sources.includes(m.id)) sources.push(m.id)
    }
  }

  return {
    id: 'search',
    category: 'domain',
    dependsOn: ['platform', ...sources],
    migrations: null,
    personalData: false,
    erasurePhase: null,
    operations: {
      async searchRecords(ctx) {
        const term = String(ctx.query.q).trim()
        if (term.length < MIN_TERM_LENGTH) {
          throw problems.validation([{ field: 'q', message: msg('api.search.kratky_vyraz', { min: MIN_TERM_LENGTH }) }])
        }
        const limit: number = ctx.query.limit
        const owners = await ctx.visibleOwners()
        const query = searchQuery(term, owners, limit)
        const wanted = SEARCH_TYPES.filter((t) => !ctx.query.type || ctx.query.type === t)
        const allowed = []
        for (const type of wanted) {
          const provider = providers.get(type)
          if (provider && ctx.principal.has(provider.permission) && (await ctx.features.moduleEnabled(provider.module))) allowed.push(provider)
        }
        const groups = await Promise.all(
          allowed.map(async (p) => {
            const hits = await p.find(ctx.db, query)
            return { type: p.type, items: hits.slice(0, limit), has_more: hits.length > limit }
          }),
        )
        return { status: 200, body: { groups } }
      },
    },
  }
}
