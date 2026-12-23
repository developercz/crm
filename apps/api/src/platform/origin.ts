import type { Tx } from './db.js'
import type { PolicyReader } from './policies.js'
import { writeAudit } from './audit.js'

// Původ záznamu převedeného importem (ADR-143): systém zdroje s id účtu, objekt zdroje a id záznamu ve zdroji.
export type RecordOrigin = { system: string; object: string; id: string }

// Zápis z běhu importu do doménového modulu. Nepotřebuje RequestContext, jen transakci běhu, politiky, uživatele,
// který běh spustil, a id korelace běhu. Zápis nepublikuje událost záznamu (ADR-143) a audituje se s odkazem na běh.
// legalEntityId je právní subjekt všech záznamů běhu. V G0 výchozí subjekt, s G1 subjekt zvolený pro běh (ADR-176).
export type ImportWriter = { tx: Tx; policies: PolicyReader; actorId: string; correlationId: string; runId: string; legalEntityId: string }

// Výsledek zápisu z importu. existing znamená, že záznam se stejným původem už existuje a nic se nezměnilo.
export type ImportOutcome = { result: 'created'; id: string } | { result: 'existing'; id: string }

export const originColumns = (o: RecordOrigin) => ({ origin_system: o.system, origin_object: o.object, origin_id: o.id })

// Původ pro odpověď API, null u záznamu, který import nezaložil.
export function originOf(row: { origin_system: string | null; origin_object: string | null; origin_id: string | null }): RecordOrigin | null {
  return row.origin_system && row.origin_object && row.origin_id ? { system: row.origin_system, object: row.origin_object, id: row.origin_id } : null
}

// Audit záznamu založeného importem. Nese jen názvy polí a odkaz na běh, žádné hodnoty (ADR-143).
export async function auditImported(w: ImportWriter, action: string, entityType: string, entityId: string, fields: string[]) {
  await writeAudit(w.tx, { actorType: 'user', actorId: w.actorId, action, entityType, entityId, changedFields: fields, reason: `import_run:${w.runId}`, correlationId: w.correlationId })
}
