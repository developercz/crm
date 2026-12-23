import type { RequestContext } from '../../platform/modules.js'
import type { Tx } from '../../platform/db.js'
import { msg, problems } from '../../platform/problem.js'

// Prázdná pole přeživšího se doplní ze sloučeného záznamu (ADR-68).
const fill = <T extends Record<string, unknown>>(survivor: T, merged: T, keys: (keyof T)[]): object => {
  const out: Record<string, unknown> = {}
  for (const k of keys) if ((survivor[k] === null || survivor[k] === '') && merged[k] !== null && merged[k] !== '') out[k as string] = merged[k]
  return out
}

async function lockPair<T extends { id: string }>(load: (id: string) => Promise<T | undefined>, a: string, b: string): Promise<[T, T]> {
  // Zámky v pořadí podle id, aby souběžná sloučení nevedla k deadlocku.
  const [first, second] = a < b ? [a, b] : [b, a]
  const x = await load(first)
  const y = await load(second)
  if (!x || !y) throw problems.notFound()
  return a < b ? [x, y] : [y, x]
}

// Sloučení firem (ADR-68, ADR-82). Firmy s různým erp_id nebo IČO sloučit nelze. Má-li erp_id jen jedna, musí přežít ona.
export async function mergeAccounts(ctx: RequestContext, survivorId: string, mergedId: string) {
  const tx = ctx.db as Tx
  const [s, m] = await lockPair((id) => tx.selectFrom('core.accounts').selectAll().where('id', '=', id).forUpdate().executeTakeFirst(), survivorId, mergedId)
  for (const r of [s, m]) if (r.status !== 'active' || r.merged_into_id) throw problems.conflict(msg('api.core.firma_je_archivovana_nebo'))
  if (s.erp_id && m.erp_id && s.erp_id !== m.erp_id) throw problems.conflict(msg('api.core.firmy_maji_ruzne_erp'))
  if (s.ico && m.ico && s.ico !== m.ico) throw problems.conflict(msg('api.core.firmy_maji_ruzne_ico'))
  if (m.erp_id && !s.erp_id) throw problems.validation([{ field: 'survivor', message: msg('api.core.prezit_musi_firma_sparovana') }])
  await tx.updateTable('core.accounts').set({ status: 'archived', merged_into_id: s.id, version: m.version + 1, updated_at: new Date() }).where('id', '=', m.id).execute()
  const version = s.version + 1
  await tx.updateTable('core.accounts').set({ ...fill(s, m, ['ico', 'dic']), version, updated_at: new Date() }).where('id', '=', s.id).execute()
  await tx.updateTable('core.contacts').set({ account_id: s.id }).where('account_id', '=', m.id).execute()
  await ctx.events.write(tx, { type: 'account.merged', aggregateType: 'account', aggregateId: s.id, aggregateVersion: version, actor: { type: 'user', id: ctx.principal.id }, correlationId: ctx.correlationId, data: { survivor_id: s.id, merged_id: m.id } })
}

// Sloučení kontaktů. Anonymizovaný, archivovaný, sloučený nebo zamčený kontakt sloučit nelze (ADR-68, ADR-83).
// Anonymizovaný vrací 409 subject-anonymized jako každý zápis k anonymizovanému kontaktu (ADR-170, ADR-171).
export async function mergeContacts(ctx: RequestContext, survivorId: string, mergedId: string) {
  const tx = ctx.db as Tx
  const [s, m] = await lockPair((id) => tx.selectFrom('core.contacts').selectAll().where('id', '=', id).forUpdate().executeTakeFirst(), survivorId, mergedId)
  for (const r of [s, m]) {
    if (r.erasure_pending) throw problems.conflict(msg('api.core.kontakt_je_zamceny_zadosti'))
    if (r.anonymized_at) throw problems.subjectAnonymized(msg('api.core.anonymizovany_kontakt_nelze_sloucit'))
    if (r.merged_into_id || r.status !== 'active') throw problems.conflict(msg('api.core.kontakt_je_archivovany_nebo_slouceny'))
  }
  await tx.updateTable('core.contacts').set({ status: 'archived', merged_into_id: s.id, version: m.version + 1, updated_at: new Date() }).where('id', '=', m.id).execute()
  const version = s.version + 1
  await tx.updateTable('core.contacts').set({ ...fill(s, m, ['first_name', 'email', 'phone', 'account_id']), version, updated_at: new Date() }).where('id', '=', s.id).execute()
  await ctx.events.write(tx, { type: 'contact.merged', aggregateType: 'contact', aggregateId: s.id, aggregateVersion: version, actor: { type: 'user', id: ctx.principal.id }, correlationId: ctx.correlationId, data: { survivor_id: s.id, merged_id: m.id } })
}
