import { randomUUID } from 'node:crypto'
import { parseArgs } from 'node:util'
import type { Db } from './db.js'
import { auditDeniedOperator, checkOperator, listDeadLetters, replayDeadLetters, type ReplaySelection } from './dead-letter.js'

// Příkazy nástroje replay-cli (ADR-135). Výstup jsou řádky JSON jen s identifikátory, typy, počty a kódy.
// Důvod přehrání jde jen do auditu, protože jde o volný text, a text výjimek se nevypisuje nikdy (ADR-142).

export type ReplayCommand =
  | { command: 'list'; handler?: string; limit: number }
  | { command: 'replay'; selection: ReplaySelection; actorId: string; reason: string }

export const EXIT_OK = 0
// Něco osiřelo nebo bylo odmítnuto, ostatní položky se přehrály.
export const EXIT_INCOMPLETE = 1
// Chybné parametry nebo operátor bez oprávnění. Nic se nezměnilo.
export const EXIT_USAGE = 2

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_REASON = 500

export const USAGE = [
  'Použití:',
  '  replay-cli list [--handler <odběratel>] [--limit <počet>]',
  '  replay-cli replay --handler <odběratel> (--event <event_id> ... | --all) --actor <id uživatele CRM> --reason <číslo požadavku nebo incidentu>',
].join('\n')

export class UsageError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

export function parseReplayCommand(argv: string[]): ReplayCommand {
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        handler: { type: 'string' },
        event: { type: 'string', multiple: true },
        all: { type: 'boolean' },
        actor: { type: 'string' },
        reason: { type: 'string' },
        limit: { type: 'string' },
      },
    })
  } catch {
    throw new UsageError('invalid_arguments')
  }
  const { values, positionals } = parsed
  if (positionals.length !== 1) throw new UsageError('missing_command')
  const command = positionals[0]
  if (command === 'list') {
    if (values.event || values.all || values.actor || values.reason) throw new UsageError('invalid_arguments')
    const limit = values.limit === undefined ? 1000 : Number(values.limit)
    if (!Number.isInteger(limit) || limit < 1 || limit > 10000) throw new UsageError('invalid_limit')
    return { command: 'list', ...(values.handler ? { handler: values.handler } : {}), limit }
  }
  if (command !== 'replay') throw new UsageError('unknown_command')
  if (values.limit) throw new UsageError('invalid_arguments')
  if (!values.handler) throw new UsageError('missing_handler')
  const events = values.event ?? []
  if (values.all && events.length) throw new UsageError('event_and_all')
  if (!values.all && !events.length) throw new UsageError('missing_event')
  if (events.some((e) => !UUID.test(e))) throw new UsageError('invalid_event_id')
  const reason = values.reason?.trim() ?? ''
  if (!reason) throw new UsageError('missing_reason')
  if (reason.length > MAX_REASON) throw new UsageError('reason_too_long')
  if (!values.actor) throw new UsageError('missing_actor')
  if (!UUID.test(values.actor)) throw new UsageError('invalid_actor')
  const selection: ReplaySelection = values.all ? { handler: values.handler, all: true } : { handler: values.handler, eventIds: events.map((e) => e.toLowerCase()) }
  return { command: 'replay', selection, actorId: values.actor.toLowerCase(), reason }
}

export type ReplayDeps = {
  db: Db
  knownHandlers: ReadonlySet<string>
  roleHas(role: string, permission: string): Promise<boolean>
  out(line: string): void
}

// Spustí příkaz a vrátí kód ukončení procesu.
export async function runReplayCommand(argv: string[], deps: ReplayDeps): Promise<number> {
  let cmd: ReplayCommand
  try {
    cmd = parseReplayCommand(argv)
  } catch (e) {
    if (!(e instanceof UsageError)) throw e
    deps.out(JSON.stringify({ error: e.code }))
    deps.out(USAGE)
    return EXIT_USAGE
  }
  if (cmd.command === 'list') {
    const items = await listDeadLetters(deps.db, { ...(cmd.handler ? { handler: cmd.handler } : {}), limit: cmd.limit })
    for (const item of items) deps.out(JSON.stringify({ ...item, known_handler: deps.knownHandlers.has(item.handler) }))
    deps.out(JSON.stringify({ count: items.length }))
    return EXIT_OK
  }
  const correlationId = `replay:${randomUUID()}`
  const check = await checkOperator(deps.db, cmd.actorId, deps.roleHas)
  if (check !== 'ok') {
    await auditDeniedOperator(deps.db, cmd.actorId, check, correlationId)
    deps.out(JSON.stringify({ error: check, correlation_id: correlationId }))
    return EXIT_USAGE
  }
  const result = await replayDeadLetters(deps.db, cmd.selection, { knownHandlers: deps.knownHandlers, actorId: cmd.actorId, reason: cmd.reason, correlationId })
  deps.out(JSON.stringify(result))
  return result.orphaned.length || result.rejected.length ? EXIT_INCOMPLETE : EXIT_OK
}
