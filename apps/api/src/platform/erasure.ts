import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import type { Handler, ModuleHandler } from './events.js'
import type { ErasureRecord, ErasureScope, ModuleDefinition } from './modules.js'
import type { Db } from './db.js'
import { writeAudit } from './audit.js'
import { errorCode } from './errors.js'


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

// ---------- deník výmazů mimo databázi (ADR-59, ADR-133, ADR-148) ----------

// Dokončený výmaz se zapíše do samostatného bucketu deníku jen s typy a id záznamů, bez osobních údajů (ADR-148).
// Obnova databáze ze zálohy ho nevrátí, takže příkaz reapply-erasures podle něj výmazy uplatní znovu.
// Prefix zůstává i v samostatném bucketu, objekty se jmenují erasure-journal/<id žádosti>.json jako dřív v bucketu příloh.
export const ERASURE_JOURNAL_PREFIX = 'erasure-journal/'

export type ErasureJournalEntry = { request_id: string; subject_type: 'contact' | 'lead'; subject_id: string; records: ErasureRecord[]; completed_at: string }

export function journalKey(requestId: string) {
  return `${ERASURE_JOURNAL_PREFIX}${requestId}.json`
}

// Zápis do bucketu deníku klíčem zapisovače. Jen HeadObject a PutObject s kontrolním součtem SHA-256 (ADR-129),
// bez čtení, mazání a kopie. Modul ani nástroj tak k deníku nedostane víc, než potřebuje.
export type ErasureJournalWriter = {
  head(key: string): Promise<{ sha256: string | null } | null>
  put(key: string, body: string): Promise<void>
}

// Čtení deníku klíčem čtenáře, jen ListObjectsV2 a GetObject. Stejné rozhraní má i starý prefix v bucketu příloh.
export type ErasureJournalReader = {
  list(prefix: string): Promise<string[]>
  get(key: string): Promise<string | null>
}

// Položky starého deníku pod prefixem erasure-journal/ v bucketu příloh z doby před ADR-148. Čte je reapply-erasures
// a úloha privacy.erasure_journal_migrate je převádí do samostatného bucketu. Mazat smí jen převedenou položku.
export type LegacyErasureJournal = ErasureJournalReader & { delete(key: string): Promise<void> }

// Deník výmazů pro modul soukromí: zapisovač samostatného bucketu, starý prefix v bucketu příloh a ověření položek
// proti schématu. Modul do deníku jen zapisuje, číst ho smí jen reapply-erasures a kontrola deníku klíčem čtenáře.
export type ErasureJournalDeps = { writer: ErasureJournalWriter; legacy: LegacyErasureJournal; validate: JournalValidator }

const sha256Hex = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

// Kanonický zápis položky s pevným pořadím polí. Stejná položka má vždy stejné bajty a SHA-256, takže zápis,
// převod ze starého umístění i čtení poznají shodu podle kontrolního součtu bez čtení obsahu.
export function serializeJournalEntry(e: ErasureJournalEntry): string {
  return JSON.stringify({
    request_id: e.request_id,
    subject_type: e.subject_type,
    subject_id: e.subject_id,
    records: e.records.map((r) => ({ record_type: r.record_type, record_id: r.record_id })),
    completed_at: e.completed_at,
  })
}

// Položka s jiným obsahem pod stejným klíčem. Deník se nepřepisuje, rozpor musí posoudit člověk.
export class JournalConflictError extends Error {
  readonly code = 'erasure_journal_conflict'
  constructor(readonly key: string) {
    super(`Deník výmazů už má pod klíčem ${key} jiný obsah`)
  }
}

// Zapíše položku idempotentně. Stejný obsah pod klíčem nechá, jiný obsah nebo objekt bez SHA-256 odmítne chybou,
// odběratel pak skončí v dead letter s alertem (ADR-135). Přepsáním by se ztratila původní položka.
export async function writeJournalEntry(writer: ErasureJournalWriter, entry: ErasureJournalEntry): Promise<'written' | 'exists'> {
  const key = journalKey(entry.request_id)
  const body = serializeJournalEntry(entry)
  const existing = await writer.head(key)
  if (!existing) {
    await writer.put(key, body)
    return 'written'
  }
  if (existing.sha256 === sha256Hex(body)) return 'exists'
  throw new JournalConflictError(key)
}

// mismatch: objekt pod klíčem dokončené žádosti nemá SHA-256 obsahu, který z žádosti v databázi vyplývá.
export type JournalInvalidReason = 'invalid_json' | 'schema' | 'key_mismatch' | 'completed_at' | 'conflict' | 'mismatch'
export type JournalSource = 'journal' | 'legacy'
export type JournalProblem = { source: JournalSource; key: string; reason: JournalInvalidReason }

// Ověření položky proti schématu z repozitáře (docs/provoz/schemas/erasure-journal-entry.v1.json, ADR-148).
export type JournalValidator = (key: string, text: string) => { entry: ErasureJournalEntry } | { reason: Exclude<JournalInvalidReason, 'conflict' | 'mismatch'> }

export function journalValidator(schemaPath: string): JournalValidator {
  const ajv = new Ajv2020({ strict: true, allErrors: true })
  addFormats.default(ajv)
  const schema = JSON.parse(readFileSync(schemaPath, 'utf8')) as Record<string, unknown>
  const { examples: _examples, ...rest } = schema
  const validate: ValidateFunction = ajv.compile(rest)
  return (key, text) => {
    let value: unknown
    try {
      value = JSON.parse(text)
    } catch {
      return { reason: 'invalid_json' }
    }
    if (!validate(value)) return { reason: 'schema' }
    const entry = value as ErasureJournalEntry
    if (key !== journalKey(entry.request_id)) return { reason: 'key_mismatch' }
    if (!/^\d{4}-\d{2}-\d{2}T/.test(entry.completed_at) || Number.isNaN(Date.parse(entry.completed_at))) return { reason: 'completed_at' }
    return { entry }
  }
}

export type JournalSources = { journal: ErasureJournalReader; legacy: ErasureJournalReader | null; validate: JournalValidator }
export type JournalContents = { entries: ErasureJournalEntry[]; problems: JournalProblem[]; fromLegacy: string[]; inJournal: Set<string> }

async function readSource(source: JournalSource, reader: ErasureJournalReader, validate: JournalValidator) {
  const valid = new Map<string, { key: string; entry: ErasureJournalEntry }>()
  const problems: JournalProblem[] = []
  for (const key of await reader.list(ERASURE_JOURNAL_PREFIX)) {
    const text = await reader.get(key)
    if (text === null) continue
    const r = validate(key, text)
    if ('reason' in r) problems.push({ source, key, reason: r.reason })
    else valid.set(r.entry.request_id, { key, entry: r.entry })
  }
  return { valid, problems }
}

// Načte a ověří celý deník dřív, než se cokoli uplatní. Během přechodu podle ADR-148 spojí samostatný bucket se starým
// prefixem v bucketu příloh: položka jen ve starém prefixu platí, stejná položka v obou se počítá jednou a rozdílný obsah
// je rozpor, který neplatí ani v jednom. Neplatné položky se vrací jen klíčem a důvodem, bez obsahu.
export async function readJournal(sources: JournalSources): Promise<JournalContents> {
  const journal = await readSource('journal', sources.journal, sources.validate)
  const legacy = sources.legacy ? await readSource('legacy', sources.legacy, sources.validate) : { valid: new Map(), problems: [] }
  const problems = [...journal.problems, ...legacy.problems]
  const entries = new Map<string, ErasureJournalEntry>()
  for (const [id, { entry }] of journal.valid) entries.set(id, entry)
  const fromLegacy: string[] = []
  for (const [id, { key, entry }] of legacy.valid) {
    const current = journal.valid.get(id)
    if (!current) {
      entries.set(id, entry)
      fromLegacy.push(id)
    } else if (serializeJournalEntry(current.entry) !== serializeJournalEntry(entry)) {
      entries.delete(id)
      problems.push({ source: 'journal', key: current.key, reason: 'conflict' }, { source: 'legacy', key, reason: 'conflict' })
    }
  }
  const ordered = [...entries.values()].sort((a, b) => Date.parse(a.completed_at) - Date.parse(b.completed_at) || a.request_id.localeCompare(b.request_id))
  return { entries: ordered, problems, fromLegacy, inJournal: new Set(journal.valid.keys()) }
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

export type ReapplyResult = { applied: boolean; requests: number; counts: Record<string, number>; legacy: number; invalid: JournalProblem[] }

// Znovu uplatní všechny výmazy z deníku v pořadí dokončení a fází registru. Obsluhy modulů jsou idempotentní,
// takže záznam, který obnova nevrátila, se jen přeskočí. Každý výmaz běží v jedné transakci a zapíše audit.
// Nejdřív se ověří celý deník v obou umístěních. Neplatná nebo rozporná položka zastaví celé uplatnění, neuplatní se nic
// a výsledek nese jen klíče a důvody (ADR-148, ADR-159). Nástroj pak skončí chybou a aplikace se nepustí k provozu.
// Spouští se po obnově ze zálohy dřív, než se aplikace pustí k provozu (runbook v docs/provoz/obnova-ze-zalohy.md).
export async function reapplyErasures(db: Db, modules: ModuleDefinition[], sources: JournalSources, log: (m: string) => void = () => {}): Promise<ReapplyResult> {
  const plan = erasurePlan(modules)
  const byId = new Map(modules.map((m) => [m.id, m]))
  const { entries, problems, fromLegacy } = await readJournal(sources)
  if (problems.length) {
    for (const p of problems) log(`neplatná položka deníku ${p.source}:${p.key} (${p.reason})`)
    log(`deník má ${problems.length} neplatných nebo rozporných položek, žádný výmaz se neuplatnil`)
    return { applied: false, requests: 0, counts: {}, legacy: fromLegacy.length, invalid: problems }
  }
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
  return { applied: true, requests: entries.length, counts, legacy: fromLegacy.length, invalid: [] }
}

export type MigrationResult = { migrated: number; problems: JournalProblem[] }

// Převod starého deníku z bucketu příloh do samostatného bucketu (ADR-148). Každou položku ověří, zapíše kanonicky
// a po kontrole SHA-256 v cílovém bucketu ji ze starého prefixu smaže. Neplatnou položku a rozpor nechá na místě,
// reapply-erasures je pak nahlásí. Opakovaný běh je bezpečný: převedená položka už ve starém prefixu není
// a položka zapsaná do obou umístění během rolling deploy se jen porovná.
export async function migrateLegacyJournal(legacy: LegacyErasureJournal, writer: ErasureJournalWriter, validate: JournalValidator): Promise<MigrationResult> {
  const problems: JournalProblem[] = []
  let migrated = 0
  for (const key of await legacy.list(ERASURE_JOURNAL_PREFIX)) {
    const text = await legacy.get(key)
    if (text === null) continue
    const r = validate(key, text)
    if ('reason' in r) {
      problems.push({ source: 'legacy', key, reason: r.reason })
      continue
    }
    try {
      await writeJournalEntry(writer, r.entry)
    } catch (e) {
      if (!(e instanceof JournalConflictError)) throw e
      problems.push({ source: 'legacy', key, reason: 'conflict' })
      continue
    }
    const stored = await writer.head(key)
    if (stored?.sha256 !== sha256Hex(serializeJournalEntry(r.entry))) throw new Error(`Položka ${key} v bucketu deníku po zápisu nesedí, starý prefix zůstává`)
    await legacy.delete(key)
    migrated++
  }
  return { migrated, problems }
}

// SHA-256 objektu pod klíčem, nebo null, když objekt neexistuje. Zapisovač ho zjistí přes HeadObject, čtenář z obsahu.
export type JournalProbe = (key: string) => Promise<{ sha256: string | null } | null>

export type CompletedCheck = { completed: number; missing: string[]; legacy_only: string[]; problems: JournalProblem[] }

// Ověří, že každá dokončená žádost má v samostatném bucketu položku přesně s obsahem, který z žádosti vyplývá (ADR-159).
// Porovnává jen SHA-256 kanonického zápisu, takže stačí HeadObject a úloha v API nepotřebuje číst ani vypisovat bucket deníku.
// Žádost bez položky hledá ve starém prefixu v bucketu příloh: shodná položka je legacy_only (převod ještě neproběhl),
// neplatná nebo jiná položka je problém, a když chybí i tam, je missing. Sdílí ji úloha privacy.erasure_journal_check
// a nástroj erasure-journal verify.
export async function checkCompleted(expected: ErasureJournalEntry[], journal: JournalProbe, legacy: ErasureJournalReader | null, validate: JournalValidator): Promise<CompletedCheck> {
  const missing: string[] = []
  const legacyOnly: string[] = []
  const problems: JournalProblem[] = []
  for (const e of expected) {
    const key = journalKey(e.request_id)
    const body = serializeJournalEntry(e)
    const stored = await journal(key)
    if (stored) {
      if (stored.sha256 !== sha256Hex(body)) problems.push({ source: 'journal', key, reason: 'mismatch' })
      continue
    }
    const text = legacy ? await legacy.get(key) : null
    if (text === null) {
      missing.push(e.request_id)
      continue
    }
    const r = validate(key, text)
    if ('reason' in r) problems.push({ source: 'legacy', key, reason: r.reason })
    else if (serializeJournalEntry(r.entry) !== body) problems.push({ source: 'legacy', key, reason: 'mismatch' })
    else legacyOnly.push(e.request_id)
  }
  return { completed: expected.length, missing: missing.sort(), legacy_only: legacyOnly.sort(), problems }
}

export type JournalVerification = {
  completed: number
  journal_entries: number
  legacy_entries: number
  missing: string[]
  legacy_only: string[]
  journal_only: number
  invalid: JournalProblem[]
  ok: boolean
}

// Úplná kontrola deníku nástrojem erasure-journal verify klíčem čtenáře (ADR-133, ADR-148, ADR-159). K porovnání dokončených
// žádostí (checkCompleted) přidá výpis obou umístění: neplatné položky bez žádosti a rozpory mezi umístěními.
// Položka bez žádosti v databázi je po obnově ze zálohy běžná, proto se jen počítá. Výstup nese jen id žádostí, klíče
// a důvody, žádné osobní údaje. Dokončené žádosti s položkami dodá modul soukromí (completedJournalEntries),
// platforma jeho tabulky nečte (ADR-139).
export async function verifyJournal(expected: ErasureJournalEntry[], sources: JournalSources): Promise<{ verification: JournalVerification; check: CompletedCheck }> {
  const { entries, problems, fromLegacy, inJournal } = await readJournal(sources)
  const probe: JournalProbe = async (key) => {
    const text = await sources.journal.get(key)
    return text === null ? null : { sha256: sha256Hex(text) }
  }
  const check = await checkCompleted(expected, probe, sources.legacy, sources.validate)
  const seen = new Set<string>()
  const invalid = [...problems, ...check.problems].filter((p) => {
    const id = `${p.source}:${p.key}:${p.reason}`
    return seen.has(id) ? false : (seen.add(id), true)
  })
  const inDb = new Set(expected.map((e) => e.request_id))
  const verification: JournalVerification = {
    completed: check.completed,
    journal_entries: inJournal.size,
    legacy_entries: fromLegacy.length,
    missing: check.missing,
    legacy_only: check.legacy_only,
    journal_only: entries.filter((e) => !inDb.has(e.request_id)).length,
    invalid,
    ok: check.missing.length === 0 && check.legacy_only.length === 0 && invalid.length === 0,
  }
  // Výsledek porovnání dokončených žádostí doplní o neplatné položky z výpisu, aby metriky viděly totéž co výstup.
  const extra = problems.filter((p) => !check.problems.some((c) => c.source === p.source && c.key === p.key))
  return { verification, check: { ...check, problems: [...check.problems, ...extra] } }
}
