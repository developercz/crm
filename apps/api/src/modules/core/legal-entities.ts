import type { Selectable } from 'kysely'
import type { OperationHandler } from '../../platform/modules.js'
import type { Database, Db, Tx } from '../../platform/db.js'
import { msg, problems } from '../../platform/problem.js'
import { etag } from '../../platform/http.js'

// Právní subjekt jako dimenze dat (ADR-176). Subjekty vlastní jádro, protože na ně vedou cizí klíče firem, kontaktů,
// leadů a obchodů a cizí klíče smějí vést jen do jádra (ADR-35). G0 má jediný výchozí subjekt založený migrací
// a API subjekty jen čte. Správa subjektů a rozsah dat po subjektu přibudou s G1.

type Row = Selectable<Database['core.legal_entities']>

export function toLegalEntity(r: Row) {
  return {
    id: r.id,
    name: r.name,
    country: r.country,
    currency: r.currency,
    default_locale: r.default_locale,
    time_zone: r.time_zone,
    calendar_id: r.calendar_id,
    is_default: r.is_default,
    status: r.status,
    version: r.version,
    created_at: new Date(r.created_at).toISOString(),
    updated_at: new Date(r.updated_at).toISOString(),
  }
}

// Id výchozího subjektu. Migrace ho zakládá vždy a databáze nedovolí výchozí subjekt archivovat ani mít dva výchozí.
// Pásmo právního subjektu uživatele (port org.user_entity_time_zone, ADR-180). Uživatelé subjekt zatím nemají (G1), proto
// pásmo výchozího subjektu. userId zůstává v signatuře, aby G1 doplnil subjekt z organizačního přiřazení bez změny volajících.
export async function userEntityTimeZone(db: Db | Tx, _userId: string): Promise<string | null> {
  const row = await db.selectFrom('core.legal_entities').select('time_zone').where('is_default', '=', true).executeTakeFirst()
  return row?.time_zone ?? null
}

export async function defaultLegalEntityId(db: Db | Tx): Promise<string> {
  const row = await db.selectFrom('core.legal_entities').select('id').where('is_default', '=', true).executeTakeFirst()
  if (!row) throw new Error('Chybí výchozí právní subjekt, migrace jádra nedoběhla (ADR-176)')
  return row.id
}

// Subjekt nového záznamu (ADR-176). Zadaný subjekt musí existovat a být aktivní, jinak 422 u daného pole. Bez zadání
// platí subjekt nadřízeného záznamu (firma u kontaktu a obchodu, lead u konverze), bez něj výchozí subjekt.
// Subjekt se čte se sdíleným zámkem řádku, takže souběžná archivace subjektu v G1 počká na konec zápisu.
export async function resolveLegalEntity(tx: Tx, given: string | null | undefined, inherited: string | null, field = 'legal_entity_id'): Promise<string> {
  if (given) {
    const row = await tx.selectFrom('core.legal_entities').select(['status']).where('id', '=', given).forShare().executeTakeFirst()
    if (!row || row.status !== 'active') throw problems.validation([{ field, message: msg('api.core.pravni_subjekt_neexistuje') }])
    return given
  }
  return inherited ?? (await defaultLegalEntityId(tx))
}

export const legalEntityOperations: Record<string, OperationHandler> = {
  async listLegalEntities(ctx) {
    let q = ctx.db.selectFrom('core.legal_entities').selectAll()
    if (!ctx.query.include_archived) q = q.where('status', '=', 'active')
    const rows = await q.orderBy('is_default', 'desc').orderBy('name').orderBy('id').execute()
    return { status: 200, body: { items: rows.map(toLegalEntity) } }
  },

  async getLegalEntity(ctx) {
    const row = await ctx.db.selectFrom('core.legal_entities').selectAll().where('id', '=', ctx.params.id).executeTakeFirst()
    if (!row) throw problems.notFound()
    return { status: 200, body: toLegalEntity(row), headers: { ETag: etag(row.version) } }
  },
}
