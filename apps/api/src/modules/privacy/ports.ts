import { definePort } from '../../platform/modules.js'
import type { Db, Tx } from '../../platform/db.js'

// Externí účastník výmazu a stav jeho potvrzení (ADR-233). Účastníky a potvrzení vlastní modul integrations, modul soukromí
// je jen zobrazí u žádosti. Port je volitelný: vypnutý modul integrations výmaz neblokuje a žádost pak účastníky neukáže.
export type ErasureWaiverReason = 'client_retired_data_destroyed' | 'confirmed_outside_crm' | 'no_copy_held'

export type ErasureParticipantView = {
  client_id: string
  client_name: string
  client_status: 'active' | 'suspended'
  // waived je odvozený stav: čekající potvrzení pozastaveného klienta prominul správce (ADR-250).
  status: 'pending' | 'due' | 'confirmed' | 'not_required' | 'waived'
  due_at: string | null
  overdue: boolean
  confirmed_at: string | null
  counts: Record<string, number>
  // Kdo klienta pozastavil v rozhodném okně účasti a pozastavení bez záznamu, kdo ho provedl. Ti nebo nikdo neprominou (ADR-257).
  suspended_by: string[]
  suspended_by_unknown: boolean
  waiver: { reason_code: ErasureWaiverReason; waived_by: string; waived_at: string } | null
}

export type ErasureParticipants = {
  forRequests(db: Db | Tx, requestIds: string[]): Promise<Map<string, ErasureParticipantView[]>>
}

export const erasureParticipantsPort = definePort<ErasureParticipants>('privacy', 'erasure_participants', { optional: true })
