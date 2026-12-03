import { sql } from 'kysely'
import { equalsFolded, folded, phoneEquals, phoneMatches, startsWith, wordStartsWith, type SearchProvider } from '../../platform/search.js'

// Globální hledání v leadech (ADR-112). Lead bez vlastníka je v rozsahu dat každého, stejně jako v seznamu leadů.
export const leadSearch: SearchProvider = {
  type: 'lead',
  permission: 'crm:leads:read',
  async find(db, q) {
    const fullName = folded(sql`concat_ws(' ', first_name, last_name)`)
    const company = folded('company_name')
    const email = folded('email')
    let query = db
      .selectFrom('leads.leads')
      .select(['id', 'first_name', 'last_name', 'company_name', 'email', 'status'])
      .select(
        sql<number>`case when ${equalsFolded(email, q)} or ${phoneEquals('phone', q)} then 0
          when ${startsWith(fullName, q)} or ${startsWith(folded('last_name'), q)} or ${startsWith(company, q)} then 1 else 2 end`.as('rank'),
      )
      .where('merged_into_id', 'is', null)
      .where('anonymized_at', 'is', null)
      .where((eb) => eb.or([wordStartsWith(fullName, q), wordStartsWith(company, q), startsWith(email, q), phoneMatches('phone', q)]))
    const owners = q.owners
    if (owners) query = query.where((eb) => eb.or([eb('owner_id', 'in', owners), eb('owner_id', 'is', null)]))
    const rows = await query.orderBy('rank').orderBy('last_name').orderBy('first_name').orderBy('id').limit(q.limit + 1).execute()
    return rows.map((r) => ({
      id: r.id,
      type: 'lead' as const,
      title: [r.first_name, r.last_name].filter(Boolean).join(' '),
      subtitle: r.company_name ?? r.email,
      status: r.status,
    }))
  },
}
