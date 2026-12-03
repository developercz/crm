import { sql } from 'kysely'
import { equalsFolded, folded, phoneEquals, phoneMatches, startsWith, wordStartsWith, type SearchProvider } from '../../platform/search.js'

// Globální hledání ve firmách a kontaktech (ADR-112). Přesná shoda identifikátoru má pořadí 0, začátek názvu 1, začátek slova 2.

export const accountSearch: SearchProvider = {
  type: 'account',
  permission: 'crm:accounts:read',
  async find(db, q) {
    const name = folded('name')
    let query = db
      .selectFrom('core.accounts')
      .select(['id', 'name', 'ico', 'status'])
      .select(sql<number>`case when ico = ${q.raw} then 0 when ${startsWith(name, q)} then 1 else 2 end`.as('rank'))
      .where('merged_into_id', 'is', null)
      .where((eb) => eb.or([eb('ico', '=', q.raw), wordStartsWith(name, q)]))
    if (q.owners) query = query.where('owner_id', 'in', q.owners)
    const rows = await query.orderBy('rank').orderBy('name').orderBy('id').limit(q.limit + 1).execute()
    return rows.map((r) => ({ id: r.id, type: 'account' as const, title: r.name, subtitle: r.ico, status: r.status }))
  },
}

export const contactSearch: SearchProvider = {
  type: 'contact',
  permission: 'crm:contacts:read',
  async find(db, q) {
    const fullName = folded(sql`concat_ws(' ', first_name, last_name)`)
    const email = folded('email')
    let query = db
      .selectFrom('core.contacts')
      .select(['id', 'first_name', 'last_name', 'email', 'status'])
      .select(
        sql<number>`case when ${equalsFolded(email, q)} or ${phoneEquals('phone', q)} then 0
          when ${startsWith(fullName, q)} or ${startsWith(folded('last_name'), q)} then 1 else 2 end`.as('rank'),
      )
      .where('merged_into_id', 'is', null)
      .where('anonymized_at', 'is', null)
      .where((eb) => eb.or([wordStartsWith(fullName, q), startsWith(email, q), phoneMatches('phone', q)]))
    if (q.owners) query = query.where('owner_id', 'in', q.owners)
    const rows = await query.orderBy('rank').orderBy('last_name').orderBy('first_name').orderBy('id').limit(q.limit + 1).execute()
    return rows.map((r) => ({
      id: r.id,
      type: 'contact' as const,
      title: [r.first_name, r.last_name].filter(Boolean).join(' '),
      subtitle: r.email,
      status: r.status,
    }))
  },
}
