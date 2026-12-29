import { json, type TenantTx } from '../../platform/db.js'
import { msg, problems } from '../../platform/problem.js'

// Účely souhlasu s verzovanými texty (ADR-227 bod 1). Změna textu vytvoří novou verzi, souhlasy se starou verzí zůstávají.
export type PurposeTexts = Record<string, { label: string; description: string }>
export type Purpose = { id: string; key: string; type: 'marketing' | 'tracking'; legalBasis: 'consent' | 'customer_exemption'; status: 'active' | 'archived'; currentVersion: number; texts: PurposeTexts; createdAt: Date; version: number }

export async function loadPurposes(tx: TenantTx, filter: { ids?: string[]; keys?: string[]; activeOnly?: boolean } = {}): Promise<Purpose[]> {
  let q = tx
    .selectFrom('consent.purposes as p')
    .innerJoin('consent.purpose_versions as v', (j) => j.onRef('v.purpose_id', '=', 'p.id').onRef('v.version', '=', 'p.current_version'))
    .select(['p.id', 'p.key', 'p.type', 'p.legal_basis', 'p.status', 'p.current_version', 'p.created_at', 'p.version', 'v.texts'])
  if (filter.ids) {
    if (!filter.ids.length) return []
    q = q.where('p.id', 'in', filter.ids)
  }
  if (filter.keys) {
    if (!filter.keys.length) return []
    q = q.where('p.key', 'in', filter.keys)
  }
  if (filter.activeOnly) q = q.where('p.status', '=', 'active')
  const rows = await q.orderBy('p.created_at').orderBy('p.key').execute()
  return rows.map((r) => ({ id: r.id, key: r.key, type: r.type as Purpose['type'], legalBasis: r.legal_basis as Purpose['legalBasis'], status: r.status as Purpose['status'], currentVersion: r.current_version, texts: r.texts, createdAt: r.created_at, version: r.version }))
}

export const purposeBody = (p: Purpose) => ({ id: p.id, key: p.key, type: p.type, legal_basis: p.legalBasis, status: p.status, current_version: p.currentVersion, texts: p.texts, created_at: p.createdAt.toISOString(), version: p.version })

// Texty musí obsahovat výchozí jazyk tenanta, aby šlo vždy něco ukázat.
export function checkTexts(texts: PurposeTexts, defaultLocale: string) {
  if (!texts[defaultLocale]) throw problems.validation([{ field: 'texts', message: msg('api.consent.chybi_vychozi_jazyk', { locale: defaultLocale }) }])
}

export async function createPurpose(tx: TenantTx, input: { key: string; type: Purpose['type']; legalBasis: Purpose['legalBasis']; texts: PurposeTexts; by: string }): Promise<Purpose> {
  if (input.type === 'tracking' && input.legalBasis === 'customer_exemption') throw problems.validation([{ field: 'legal_basis', message: msg('api.consent.mereni_jen_se_souhlasem') }])
  const exists = await tx.selectFrom('consent.purposes').select('id').where('key', '=', input.key).executeTakeFirst()
  if (exists) throw problems.conflict(msg('api.consent.ucel_existuje', { key: input.key }))
  const row = await tx.insertInto('consent.purposes').values({ tenant_id: tx.tenantId, key: input.key, type: input.type, legal_basis: input.legalBasis }).returning('id').executeTakeFirstOrThrow()
  await tx.insertInto('consent.purpose_versions').values({ tenant_id: tx.tenantId, purpose_id: row.id, version: 1, texts: json(input.texts), created_by: input.by }).execute()
  return (await loadPurposes(tx, { ids: [row.id] }))[0]!
}

export async function updatePurpose(tx: TenantTx, p: Purpose, input: { texts?: PurposeTexts; status?: Purpose['status'] }, by: string): Promise<Purpose> {
  let current = p.currentVersion
  if (input.texts && JSON.stringify(input.texts) !== JSON.stringify(p.texts)) {
    current += 1
    await tx.insertInto('consent.purpose_versions').values({ tenant_id: tx.tenantId, purpose_id: p.id, version: current, texts: json(input.texts), created_by: by }).execute()
  }
  await tx
    .updateTable('consent.purposes')
    .set((eb) => ({ current_version: current, status: input.status ?? p.status, version: eb('version', '+', 1) }))
    .where('id', '=', p.id)
    .execute()
  return (await loadPurposes(tx, { ids: [p.id] }))[0]!
}

export const labelOf = (p: Purpose, locale: string, fallback: string) => p.texts[locale] ?? p.texts[fallback] ?? Object.values(p.texts)[0]!
