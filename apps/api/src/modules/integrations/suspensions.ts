import { sql } from 'kysely'
import type { Db, Tx } from '../../platform/db.js'

// Období pozastavení integračního klienta (ADR-257). Registr drží každé období s tím, kdo ho zahájil a kdo ho ukončil,
// protože changed_by klienta přepíše každá další úprava. Podle období se určí, kdo nesmí prominout potvrzení výmazu.

export type CurrentSuspension = { suspended_at: Date; suspended_by: string | null }

// Změna stavu klienta v transakci úpravy, se zamčeným řádkem klienta. Pozastavení otevře období, aktivace ho uzavře.
export async function recordStatusChange(tx: Tx, clientId: string, status: 'active' | 'suspended', actorId: string, at: Date) {
  if (status === 'suspended') {
    await tx.insertInto('integrations.client_suspensions').values({ client_id: clientId, suspended_at: at, suspended_by: actorId, activated_at: null, activated_by: null, origin: 'api' }).execute()
    return
  }
  await tx
    .updateTable('integrations.client_suspensions')
    .set({ activated_at: at, activated_by: actorId })
    .where('client_id', '=', clientId)
    .where('activated_at', 'is', null)
    .execute()
}

// Trvající pozastavení klientů podle id pro registr. Aktivní klient trvající období nemá.
export async function currentSuspensions(db: Db | Tx, clientIds: string[]): Promise<Map<string, CurrentSuspension>> {
  if (!clientIds.length) return new Map()
  const rows = await db
    .selectFrom('integrations.client_suspensions')
    .select(['client_id', 'suspended_at', 'suspended_by'])
    .where('client_id', 'in', clientIds)
    .where('activated_at', 'is', null)
    .execute()
  return new Map(rows.map((r) => [r.client_id, { suspended_at: new Date(r.suspended_at), suspended_by: r.suspended_by }]))
}

export type WaiverExclusion = { suspendedBy: string[]; unknown: boolean }

// Kdo nesmí prominout potvrzení účasti (ADR-257). Rozhodné okno účasti začíná zámkem žádosti a trvá do teď. Patří do něj
// každé období pozastavení klienta, které v okně trvalo aspoň chvíli, tedy trvající pozastavení i to zahájené před zámkem
// a každé ukončené až po zámku. Období bez záznamu, kdo ho zahájil, znamená, že prominout nesmí nikdo (fail-closed).
// Klíč výsledku je request_id a client_id spojené dvojtečkou.
export async function waiverExclusions(db: Db | Tx, requestIds: string[]): Promise<Map<string, WaiverExclusion>> {
  const out = new Map<string, WaiverExclusion>()
  if (!requestIds.length) return out
  const rows = await db
    .selectFrom('integrations.erasure_confirmations as c')
    .innerJoin('integrations.erasure_notices as n', 'n.request_id', 'c.request_id')
    .innerJoin('integrations.client_suspensions as s', 's.client_id', 'c.client_id')
    .select(['c.request_id', 'c.client_id', 's.suspended_by'])
    .where('c.request_id', 'in', requestIds)
    .where((eb) => eb.or([eb('s.activated_at', 'is', null), eb('s.activated_at', '>=', eb.ref('n.locked_at'))]))
    .orderBy('s.suspended_at')
    .orderBy('s.id')
    .execute()
  for (const r of rows) {
    const key = `${r.request_id}:${r.client_id}`
    const e = out.get(key) ?? { suspendedBy: [], unknown: false }
    if (r.suspended_by === null) e.unknown = true
    else if (!e.suspendedBy.includes(r.suspended_by)) e.suspendedBy.push(r.suspended_by)
    out.set(key, e)
  }
  return out
}

// Sdílený zámek řádku klienta, aby se stav ani období pozastavení nezměnily mezi kontrolou a zápisem prominutí.
export async function lockClientShared(tx: Tx, clientId: string) {
  await sql`SELECT 1 FROM integrations.clients WHERE id = ${clientId} FOR SHARE`.execute(tx)
}
