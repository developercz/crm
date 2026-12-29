import { definePort } from '../../platform/modules.js'
import type { Db, Tx } from '../../platform/db.js'

// Externí účastník výmazu a stav jeho potvrzení (ADR-233). Účastníky a potvrzení vlastní modul integrations, modul soukromí
// je jen zobrazí u žádosti. Port je volitelný: vypnutý modul integrations výmaz neblokuje a žádost pak účastníky neukáže.
export type ErasureParticipantView = {
  client_id: string
  client_name: string
  status: 'pending' | 'due' | 'confirmed' | 'not_required'
  due_at: string | null
  overdue: boolean
  confirmed_at: string | null
  counts: Record<string, number>
}

export type ErasureParticipants = {
  forRequests(db: Db | Tx, requestIds: string[]): Promise<Map<string, ErasureParticipantView[]>>
}

export const erasureParticipantsPort = definePort<ErasureParticipants>('privacy', 'erasure_participants', { optional: true })
