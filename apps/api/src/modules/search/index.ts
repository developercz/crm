import type { ModuleDefinition } from '../../platform/modules.js'
import { visibleOwners } from '../../platform/permissions.js'
import { msg, problems } from '../../platform/problem.js'
import { SEARCH_TYPES, searchQuery, type SearchProvider } from '../../platform/search.js'

const MIN_TERM_LENGTH = 2

// Globální hledání (ADR-112). Poskytovatele dodávají moduly v registru, tento modul je spojí do skupin podle typu.
// Skupina typu bez oprávnění ke čtení chybí. Rozsah dat platí pro všechny skupiny stejně (ADR-28).
export function createSearchModule(modules: ModuleDefinition[]): ModuleDefinition {
  const providers = new Map<string, SearchProvider>()
  const sources: string[] = []
  for (const m of modules) {
    for (const p of m.search ?? []) {
      providers.set(p.type, p)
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
        const owners = await visibleOwners(ctx.db, ctx.principal, await ctx.policies.today())
        const query = searchQuery(term, owners, limit)
        const wanted = SEARCH_TYPES.filter((t) => !ctx.query.type || ctx.query.type === t)
        const allowed = wanted.flatMap((type) => {
          const provider = providers.get(type)
          return provider && ctx.principal.has(provider.permission) ? [provider] : []
        })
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
