import { randomUUID } from 'node:crypto'
import type { Handler, ModuleHandler } from './events.js'
import type { ErasureRecord, ErasureScope, ModuleDefinition } from './modules.js'
import type { Db } from './db.js'
import type { ObjectStorage } from './storage.js'
import { writeAudit } from './audit.js'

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
        reapplied: false,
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

// Všichni odběratelé událostí s modulem z registru: obsluhy modulů a účastníci výmazu.
// Účastníci výmazu běží i u vypnutého modulu (ADR-83, ADR-137), relay je pozná podle příznaku always, ne podle jména.
export function eventHandlersOf(modules: ModuleDefinition[]): ModuleHandler[] {
  return [
    ...modules.flatMap((m) => (m.eventHandlers ?? []).map((h) => ({ ...h, module: m.id }))),
    ...modules.filter((m) => m.erase).map((m) => ({ ...erasureParticipant(m), module: m.id, always: true })),
  ]
}

// Fáze výmazu a moduly v nich podle registru, vzestupně (ADR-67).
export function erasurePlan(modules: ModuleDefinition[]): { phase: number; modules: string[] }[] {
  const phases = new Map<number, string[]>()
  for (const m of modules) if (m.erase && m.erasurePhase !== null) phases.set(m.erasurePhase, [...(phases.get(m.erasurePhase) ?? []), m.id])
  return [...phases.entries()].sort((a, b) => a[0] - b[0]).map(([phase, ids]) => ({ phase, modules: ids }))
}

// ---------- deník výmazů mimo databázi (ADR-59, ADR-133) ----------

// Dokončený výmaz se zapíše do úložiště mimo databázi jen s typy a id záznamů, bez osobních údajů.
// Obnova databáze ze zálohy ho nevrátí, takže příkaz reapply-erasures podle něj výmazy uplatní znovu.
export const ERASURE_JOURNAL_PREFIX = 'erasure-journal/'

export type ErasureJournalEntry = { request_id: string; subject_type: 'contact' | 'lead'; subject_id: string; records: ErasureRecord[]; completed_at: string }

export function journalKey(requestId: string) {
  return `${ERASURE_JOURNAL_PREFIX}${requestId}.json`
}

function scopeOf(e: ErasureJournalEntry): ErasureScope {
  return {
    requestId: e.request_id,
    subjectType: e.subject_type,
    subjectId: e.subject_id,
    records: e.records,
    contactIds: e.records.filter((r) => r.record_type === 'contact').map((r) => r.record_id),
    leadIds: e.records.filter((r) => r.record_type === 'lead').map((r) => r.record_id),
    reapplied: true,
  }
}

// Znovu uplatní všechny výmazy z deníku v pořadí dokončení a fází registru. Obsluhy modulů jsou idempotentní,
// takže záznam, který obnova nevrátila, se jen přeskočí. Každý výmaz běží v jedné transakci a zapíše audit.
// Spouští se po obnově ze zálohy dřív, než se aplikace pustí k provozu (runbook v docs/provoz/obnova-ze-zalohy.md).
export async function reapplyErasures(
  db: Db,
  modules: ModuleDefinition[],
  storage: Pick<ObjectStorage, 'list' | 'getText'>,
  log: (m: string) => void = () => {},
): Promise<{ requests: number; counts: Record<string, number> }> {
  const plan = erasurePlan(modules)
  const byId = new Map(modules.map((m) => [m.id, m]))
  const entries: ErasureJournalEntry[] = []
  for (const key of await storage.list(ERASURE_JOURNAL_PREFIX)) {
    const text = await storage.getText(key)
    if (text) entries.push(JSON.parse(text) as ErasureJournalEntry)
  }
  entries.sort((a, b) => a.completed_at.localeCompare(b.completed_at))
  const counts: Record<string, number> = {}
  for (const entry of entries) {
    const scope = scopeOf(entry)
    await db.transaction().execute(async (tx) => {
      for (const { modules: ids } of plan) {
        for (const id of ids) {
          for (const [k, n] of Object.entries(await byId.get(id)!.erase!(tx, scope))) counts[`${id}.${k}`] = (counts[`${id}.${k}`] ?? 0) + n
        }
      }
      await writeAudit(tx, { actorType: 'system', actorId: null, action: 'privacy.erasure_reapplied', entityType: 'erasure_request', entityId: entry.request_id, changedFields: [], correlationId: entry.request_id })
    })
    log(`výmaz ${entry.request_id} uplatněn znovu`)
  }
  return { requests: entries.length, counts }
}
