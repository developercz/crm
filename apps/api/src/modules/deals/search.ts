import { sql } from 'kysely'
import { folded, startsWith, wordStartsWith, type SearchProvider } from '../../platform/search.js'
import { accountNames } from '../core/index.js'

// Globální hledání v obchodech podle názvu (ADR-112). Stav se odvozuje z příznaků fáze (ADR-45).
export const dealSearch: SearchProvider = {
  type: 'deal',
  permission: 'crm:deals:read',
  async find(db, q) {
    const name = folded('d.name')
    let query = db
      .selectFrom('deals.deals as d')
      .innerJoin('deals.stages as s', 's.id', 'd.stage_id')
      .select(['d.id', 'd.name', 'd.account_id', 's.is_won', 's.is_lost'])
      .select(sql<number>`case when ${startsWith(name, q)} then 1 else 2 end`.as('rank'))
      .where(wordStartsWith(name, q))
    if (q.owners) query = query.where('d.owner_id', 'in', q.owners)
    const rows = await query.orderBy('rank').orderBy('d.name').orderBy('d.id').limit(q.limit + 1).execute()
    const accounts = await accountNames(db, [...new Set(rows.map((r) => r.account_id))])
    return rows.map((r) => ({
      id: r.id,
      type: 'deal' as const,
      title: r.name,
      subtitle: accounts.get(r.account_id) ?? null,
      status: r.is_won ? 'won' : r.is_lost ? 'lost' : 'open',
    }))
  },
}
