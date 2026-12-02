import { createHash } from 'node:crypto'
import type { Tx } from './db.js'
import { problems } from './problem.js'

export type StoredResponse = { status: number; body: unknown; headers: Record<string, string> }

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
// unikátního indexu a po potvrzení první transakce dostane uloženou odpověď.
export async function reserve(
  tx: Tx,
  k: { userId: string; operationId: string; key: string; hash: string },
): Promise<StoredResponse | null> {
  const inserted = await tx
    .insertInto('platform.idempotency_keys')
    .values({ user_id: k.userId, operation_id: k.operationId, key: k.key, request_hash: k.hash, status_code: null, response_body: null, response_headers: null })
    .onConflict((oc) => oc.columns(['user_id', 'operation_id', 'key']).doNothing())
    .returning('key')
    .executeTakeFirst()
  if (inserted) return null
  const existing = await tx
    .selectFrom('platform.idempotency_keys')
    .select(['request_hash', 'status_code', 'response_body', 'response_headers'])
    .where('user_id', '=', k.userId)
    .where('operation_id', '=', k.operationId)
    .where('key', '=', k.key)
    .executeTakeFirstOrThrow()
  if (existing.request_hash !== k.hash) throw problems.idempotencyMismatch()
  if (existing.status_code === null) throw problems.idempotencyInProgress()
  return {
    status: existing.status_code,
    body: existing.response_body,
    headers: (existing.response_headers ?? {}) as Record<string, string>,
  }
}

export async function store(tx: Tx, k: { userId: string; operationId: string; key: string }, res: StoredResponse) {
  await tx
    .updateTable('platform.idempotency_keys')
    .set({
      status_code: res.status,
      response_body: JSON.stringify(res.body ?? null),
      response_headers: JSON.stringify(res.headers),
    })
    .where('user_id', '=', k.userId)
    .where('operation_id', '=', k.operationId)
    .where('key', '=', k.key)
    .execute()
}
