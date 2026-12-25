import { definePort } from '../../platform/modules.js'
import type { Db, Tx } from '../../platform/db.js'

// Porty organizace (ADR-139). Vlastní je modul org, implementuje je jádro, které vlastní právní subjekty (ADR-176).
// Org nesmí importovat jádro, protože jádro závisí na org.

// Časové pásmo právního subjektu uživatele pro jeho efektivní pásmo (ADR-180). Dokud uživatelé subjekt nemají (G1),
// je to pásmo výchozího subjektu. G1 ho odvodí z organizačního přiřazení s platností ke dni.
export type UserEntityTimeZone = (db: Db | Tx, userId: string) => Promise<string | null>

export const userEntityTimeZonePort = definePort<UserEntityTimeZone>('org', 'user_entity_time_zone')

export const allOrgPorts = [userEntityTimeZonePort]
