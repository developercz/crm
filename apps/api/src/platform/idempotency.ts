import { createHash } from 'node:crypto'
import type { Tx } from './db.js'
import type { Contract } from './contract.js'
import type { ModuleDefinition, ReplayRef, ReplayValue } from './modules.js'
import { msg, ProblemError, problems, type MsgParam } from './problem.js'

// Klíč idempotence bez osobních údajů (ADR-142). Ukládá se stavový kód, hlavičky deklarované kontraktem kromě ETag
// a odkaz na záznam, u chybové odpovědi bez výjimky typ problému a klíč textu. Tělo odpovědi se neukládá,
// opakování ho znovu načte (app.ts). Klíč platí 24 hodin (úloha platform.housekeeping).
export type StoredOutcome =
  | { kind: 'ref'; status: number; headers: Record<string, string>; ref: ReplayRef }
  | { kind: 'problem'; status: number; headers: Record<string, string>; slug: string; key: string | null; args: ProblemArgs | null }
  // Řádek zapsaný starým podem před vydáním 1 úkolu B6, s uloženým tělem. Vrací se beze změny, dokud ho úklid
  // po 24 hodinách nesmaže. Vydání 2 tuto větev odstraní (docs/provoz/technicka-uloziste.md).
  | { kind: 'legacy'; status: number; headers: Record<string, string>; body: unknown }

// Parametry textu problému a chyby polí jako klíče textů s parametry. Hodnoty parametrů jsou jen kódy, čísla a seznamy kódů.
type Params = Record<string, MsgParam>
export type ProblemArgs = { params?: Params; errors?: { field: string; key: string; params?: Params }[] }

export type OutcomeToStore = { status: number; headers: Record<string, string> } & ({ ref: ReplayRef } | { problem: ProblemError })

// Povolený tvar hodnot v klíči: UUID a kódy ze znaků písmena, číslice, tečka, podtržítko, dvojtečka a pomlčka,
// nezáporná celá čísla a v result_ids i null a pole kódů. Volný text by mohl nést osobní údaje, proto zápis jiného tvaru selže.
const CODE = /^[A-Za-z0-9._:-]{1,100}$/
const isCode = (v: unknown): v is string => typeof v === 'string' && CODE.test(v)
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0

function checkParams(params: Params | undefined): boolean {
  return Object.entries(params ?? {}).every(([k, v]) => isCode(k) && (isCode(v) || (typeof v === 'number' && Number.isFinite(v)) || (Array.isArray(v) && v.every(isCode))))
}

function checkValue(v: ReplayValue): boolean {
  return v === null || isCode(v) || isCount(v) || (Array.isArray(v) && v.every(isCode))
}

export class IdempotencyShapeError extends Error {
  constructor(what: string) {
    super(`klíč idempotence: ${what} nemá povolený tvar`)
    this.name = 'IdempotencyShapeError'
  }
}

export function checkOutcome(o: OutcomeToStore): void {
  for (const [k, v] of Object.entries(o.headers)) if (!isCode(k) || !isCode(v)) throw new IdempotencyShapeError(`hlavička ${isCode(k) ? k : '?'}`)
  if ('problem' in o) {
    const p = o.problem
    // Parametry textu a chyby polí mohou nést hodnoty z požadavku, proto se uloží jen kódy a čísla. Jinou chybovou
    // odpověď bez výjimky modul vracet nesmí.
    if (!isCode(p.slug)) throw new IdempotencyShapeError('typ problému')
    if (p.detail && (!isCode(p.detail.key) || !checkParams(p.detail.params))) throw new IdempotencyShapeError('text problému')
    for (const e of p.errors ?? []) if (!isCode(e.field) || !isCode(e.message.key) || !checkParams(e.message.params)) throw new IdempotencyShapeError('chyba pole problému')
    return
  }
  const { resourceId, resultIds } = o.ref
  if (resourceId !== null && !isCode(resourceId)) throw new IdempotencyShapeError('resource_id')
  for (const [k, v] of Object.entries(resultIds ?? {})) if (!isCode(k) || !checkValue(v)) throw new IdempotencyShapeError(`result_ids.${isCode(k) ? k : '?'}`)
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const obj = value as Record<string, unknown>
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`)
    .join(',')}}`
}

export function requestHash(parts: unknown): string {
  return createHash('sha256').update(canonical(parts)).digest('hex')
}

// Rezervace klíče ve stejné transakci jako změna. Souběžný požadavek se stejným klíčem čeká na zámek
// unikátního indexu a po potvrzení první transakce dostane uložený výsledek.
export async function reserve(
  tx: Tx,
  k: { userId: string; operationId: string; key: string; hash: string },
): Promise<StoredOutcome | null> {
  const inserted = await tx
    .insertInto('platform.idempotency_keys')
    .values({ user_id: k.userId, operation_id: k.operationId, key: k.key, request_hash: k.hash, status_code: null, response_body: null, response_headers: null })
    .onConflict((oc) => oc.columns(['user_id', 'operation_id', 'key']).doNothing())
    .returning('key')
    .executeTakeFirst()
  if (inserted) return null
  const existing = await tx
    .selectFrom('platform.idempotency_keys')
    .select(['request_hash', 'status_code', 'response_body', 'response_headers', 'resource_id', 'result_ids', 'problem_type', 'problem_key', 'problem_args'])
    .where('user_id', '=', k.userId)
    .where('operation_id', '=', k.operationId)
    .where('key', '=', k.key)
    .executeTakeFirstOrThrow()
  if (existing.request_hash !== k.hash) throw problems.idempotencyMismatch()
  if (existing.status_code === null) throw problems.idempotencyInProgress()
  const status = existing.status_code
  const headers = (existing.response_headers ?? {}) as Record<string, string>
  if (existing.response_body !== null) return { kind: 'legacy', status, headers, body: existing.response_body }
  if (existing.problem_type !== null) return { kind: 'problem', status, headers, slug: existing.problem_type, key: existing.problem_key, args: (existing.problem_args ?? null) as ProblemArgs | null }
  return { kind: 'ref', status, headers, ref: { resourceId: existing.resource_id, resultIds: (existing.result_ids ?? null) as Record<string, ReplayValue> | null } }
}

// Jediný zápis výsledku do platform.idempotency_keys. Tvar hodnot se ověří, jiný tvar shodí požadavek chybou 500
// a transakce s rezervací i změnou se vrátí.
export async function store(tx: Tx, k: { userId: string; operationId: string; key: string }, o: OutcomeToStore) {
  checkOutcome(o)
  const values =
    'problem' in o
      ? { resource_id: null, result_ids: null, problem_type: o.problem.slug, problem_key: o.problem.detail?.key ?? null, problem_args: problemArgs(o.problem) }
      : { resource_id: o.ref.resourceId, result_ids: o.ref.resultIds ? JSON.stringify(o.ref.resultIds) : null, problem_type: null, problem_key: null, problem_args: null }
  await tx
    .updateTable('platform.idempotency_keys')
    .set({ status_code: o.status, response_headers: JSON.stringify(o.headers), ...values })
    .where('user_id', '=', k.userId)
    .where('operation_id', '=', k.operationId)
    .where('key', '=', k.key)
    .execute()
}

function problemArgs(p: ProblemError): string | null {
  const args: ProblemArgs = {
    ...(p.detail?.params ? { params: p.detail.params } : {}),
    ...(p.errors?.length ? { errors: p.errors.map((e) => ({ field: e.field, key: e.message.key, ...(e.message.params ? { params: e.message.params } : {}) })) } : {}),
  }
  return Object.keys(args).length ? JSON.stringify(args) : null
}

// Problém z uloženého typu, klíče textu a parametrů. Text se přeloží až při odeslání v jazyce uživatele.
export function storedProblem(o: Extract<StoredOutcome, { kind: 'problem' }>): ProblemError {
  const detail = o.key ? msg(o.key, o.args?.params) : undefined
  const errors = o.args?.errors?.map((e) => ({ field: e.field, message: msg(e.key, e.params) }))
  return new ProblemError(o.status, o.slug, detail, errors)
}

// Hlavičky odpovědi zápisu, které se ukládají: deklarované kontraktem u daného stavu kromě ETag, který opakování
// bere z aktuálního čtení, a Idempotent-Replayed, kterou opakování přidá.
export function storedHeaders(declared: string[], headers: Record<string, string> | undefined): Record<string, string> {
  const allowed = new Set(declared.map((h) => h.toLowerCase()).filter((h) => h !== 'etag' && h !== 'idempotent-replayed'))
  return Object.fromEntries(Object.entries(headers ?? {}).filter(([k]) => allowed.has(k.toLowerCase())))
}

// Každá implementovaná operace s klíčem idempotence má opakování. Čtecí operace je GET téhož modulu s jediným
// parametrem cesty id. Chyba zastaví start aplikace stejně jako trasa mimo kontrakt (ADR-94, ADR-142).
export function checkReplays(contract: Contract, modules: ModuleDefinition[]): string[] {
  const errors: string[] = []
  const idempotent = (id: string) => contract.operations.get(id)?.parameters.some((p) => p.in === 'header' && p.name === 'Idempotency-Key') ?? false
  for (const m of modules) {
    for (const id of Object.keys(m.operations)) {
      if (idempotent(id) && !m.replays?.[id]) errors.push(`${m.id}: operace ${id} s Idempotency-Key nemá opakování (replays)`)
    }
    for (const [id, spec] of Object.entries(m.replays ?? {})) {
      if (!m.operations[id]) errors.push(`${m.id}: opakování operace ${id}, kterou modul neimplementuje`)
      else if (!idempotent(id)) errors.push(`${m.id}: opakování operace ${id} bez Idempotency-Key`)
      if (typeof spec.read !== 'string') continue
      const read = contract.operations.get(spec.read)
      const pathParams = read?.parameters.filter((p) => p.in === 'path').map((p) => p.name) ?? []
      if (!read || read.method !== 'get') errors.push(`${m.id}: čtení ${spec.read} pro opakování ${id} není operace GET kontraktu`)
      else if (!m.operations[spec.read]) errors.push(`${m.id}: čtení ${spec.read} pro opakování ${id} neimplementuje tentýž modul`)
      else if (pathParams.join() !== 'id') errors.push(`${m.id}: čtení ${spec.read} pro opakování ${id} nemá jediný parametr cesty id`)
    }
  }
  return errors
}
