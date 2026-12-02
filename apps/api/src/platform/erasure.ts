import { randomUUID } from 'node:crypto'
import type { Handler } from './events.js'
import type { ErasureRecord, ErasureScope, ModuleDefinition } from './modules.js'

// Kód chyby bez osobních údajů. Text výjimky může obsahovat hodnoty z databáze, proto se nepoužije.
function errorCode(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code
  return typeof code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(code) ? code : 'module_error'
}

// Účastník výmazu za modul (ADR-67). Odebírá privacy.erasure_phase_started, ve své fázi anonymizuje
// a výsledek potvrdí privacy.erasure_module_finished ve stejné transakci. Selhání potvrdí s kódem chyby,
// aby žádost přešla do failed a dala se opakovat. Obsluha běží i u vypnutého modulu.
export function erasureParticipant(m: ModuleDefinition): Handler {
  const erase = m.erase!
  return {
    name: `erasure:${m.id}`,
    types: ['privacy.erasure_phase_started'],
    async handle(event, { db, events }) {
      const d = event.data as { erasure_request_id: string; subject_type: 'contact' | 'lead'; subject_id: string; records: ErasureRecord[]; phase: number }
      if (d.phase !== m.erasurePhase) return
      const scope: ErasureScope = {
        requestId: d.erasure_request_id,
        subjectType: d.subject_type,
        subjectId: d.subject_id,
        records: d.records,
        contactIds: d.records.filter((r) => r.record_type === 'contact').map((r) => r.record_id),
        leadIds: d.records.filter((r) => r.record_type === 'lead').map((r) => r.record_id),
      }
      const runId = randomUUID()
      const finished = (outcome: 'completed' | 'failed', counts: Record<string, number>, error: string | null) => ({
        type: 'privacy.erasure_module_finished',
        aggregateType: 'erasure_module_run',
        aggregateId: runId,
        aggregateVersion: 1,
        actor: { type: 'system' as const, id: null },
        correlationId: event.correlation_id,
        causationId: event.event_id,
        data: { run_id: runId, erasure_request_id: d.erasure_request_id, module_id: m.id, phase: d.phase, outcome, error_code: error, counts },
      })
      try {
        await db.transaction().execute(async (tx) => {
          const counts = await erase(tx, scope)
          await events.write(tx, finished('completed', counts, null))
        })
      } catch (e) {
        await db.transaction().execute(async (tx) => {
          await events.write(tx, finished('failed', {}, errorCode(e)))
        })
      }
    },
  }
}

// Všichni odběratelé událostí: obsluhy modulů a účastníci výmazu.
export function eventHandlersOf(modules: ModuleDefinition[]): Handler[] {
  return [...modules.flatMap((m) => m.eventHandlers ?? []), ...modules.filter((m) => m.erase).map(erasureParticipant)]
}

// Fáze výmazu a moduly v nich podle registru, vzestupně (ADR-67).
export function erasurePlan(modules: ModuleDefinition[]): { phase: number; modules: string[] }[] {
  const phases = new Map<number, string[]>()
  for (const m of modules) if (m.erase && m.erasurePhase !== null) phases.set(m.erasurePhase, [...(phases.get(m.erasurePhase) ?? []), m.id])
  return [...phases.entries()].sort((a, b) => a[0] - b[0]).map(([phase, ids]) => ({ phase, modules: ids }))
}
