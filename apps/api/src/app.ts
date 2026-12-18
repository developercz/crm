import { randomUUID } from 'node:crypto'
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify'
import type { Contract, Operation } from './platform/contract.js'
import type { Db, Tx } from './platform/db.js'
import type { Authenticator } from './platform/auth.js'
import { teamMembershipPort, visibleOwners, type PermissionService } from './platform/permissions.js'
import type { EventWriter } from './platform/events.js'
import type { HandlerResult, ModuleDefinition, PortResolver, RequestContext } from './platform/modules.js'
import { checkRegistry } from './platform/modules.js'
import { msg, ProblemError, problems, type Localization } from './platform/problem.js'
import { parseIfMatch } from './platform/http.js'
import { requestHash, reserve, store } from './platform/idempotency.js'
import type { Metrics } from './platform/metrics.js'
import type { PolicyReader } from './platform/policies.js'
import { knownUser, type UserRegistry } from './platform/users.js'
import { writeAudit } from './platform/audit.js'

export type AppDeps = {
  contract: Contract
  db: Db
  authenticate: Authenticator
  permissions: PermissionService
  events: EventWriter
  policies: PolicyReader
  users?: UserRegistry
  modules: ModuleDefinition[]
  ports: PortResolver
  metrics?: Metrics
  logLevel?: string
  localization: Localization
}

// Přihlášený uživatel požadavku pro jazyk chybové odpovědi.
const requestUser = new WeakMap<FastifyRequest, string>()

const header = (req: FastifyRequest, name: string): string | undefined => {
  const v = req.headers[name.toLowerCase()]
  return Array.isArray(v) ? v[0] : v
}

// Chyba v logu bez osobních údajů (ADR-128). Chyba Postgresu nese hodnoty řádku v detail, where i v textu zprávy,
// proto se z ní loguje jen kód SQLSTATE a jména objektů. Ostatní chyby mají zprávu a zásobník z kódu aplikace.
export function logError(err: unknown): { type: string; message: string; stack: string; [key: string]: unknown } {
  const e = (err ?? {}) as { name?: string; message?: string; stack?: string; code?: unknown; constraint?: string; table?: string; column?: string; schema?: string; routine?: string }
  if (typeof e.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code)) {
    // První řádek zásobníku opakuje zprávu, zůstanou jen místa v kódu.
    const frames = (e.stack ?? '').split('\n').filter((l) => l.trimStart().startsWith('at ')).join('\n')
    return { type: 'DatabaseError', message: `SQLSTATE ${e.code}`, stack: frames, code: e.code, schema: e.schema, table: e.table, column: e.column, constraint: e.constraint, routine: e.routine }
  }
  return { type: e.name ?? typeof err, message: e.message ?? '', stack: e.stack ?? '', ...(typeof e.code === 'string' ? { code: e.code } : {}) }
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const registryErrors = checkRegistry(deps.modules)
  if (registryErrors.length) throw new Error(`Registr modulů je neplatný:\n${registryErrors.join('\n')}`)

  const app = Fastify({
    logger: {
      level: deps.logLevel ?? 'info',
      // Logy bez osobních údajů: jen šablona trasy, ne URL s parametry a hledanými výrazy.
      serializers: {
        req: (req) => ({ id: req.id, method: req.method, route: req.routeOptions?.url }),
        res: (res) => ({ statusCode: res.statusCode }),
        err: logError,
      },
    },
    // Id požadavku je correlation_id v auditu a událostech, proto ho volí server, ne klient.
    // Id z ingressu nebo od klienta zůstane v logu zvlášť, aby šlo požadavek dohledat.
    genReqId: () => randomUUID(),
    exposeHeadRoutes: false,
    bodyLimit: 1024 * 1024,
  })

  app.addHook('onRequest', async (req) => {
    const given = req.headers['x-request-id']
    if (typeof given === 'string' && /^[A-Za-z0-9._-]{1,100}$/.test(given)) req.log = req.log.child({ client_request_id: given })
  })

  // Každá trasa musí být operací kontraktu, jinak start skončí (ADR-94).
  const allowed = new Set([...deps.contract.operations.values()].map((o) => `${o.method.toUpperCase()} ${o.routePath}`))
  app.addHook('onRoute', (route) => {
    for (const m of [route.method].flat()) {
      if (!allowed.has(`${m} ${route.url}`)) throw new Error(`Trasa ${m} ${route.url} není v kontraktu`)
    }
  })

  const render = async (req: FastifyRequest, problem: ProblemError) => {
    const locale = await deps.localization.locale(requestUser.get(req) ?? null, header(req, 'accept-language'))
    return { locale, body: problem.toBody(await deps.localization.translator(locale), String(req.id)) }
  }

  app.setErrorHandler(async (err, req, reply) => {
    let problem: ProblemError
    if (err instanceof ProblemError) problem = err
    else if ((err as { code?: string }).code === 'FST_ERR_CTP_BODY_TOO_LARGE') problem = new ProblemError(413, 'too-large')
    else if ((err as { statusCode?: number }).statusCode && (err as { statusCode: number }).statusCode < 500) {
      problem = problems.validation([{ field: '(tělo)', message: msg('api.platform.neplatny_format_pozadavku') }])
    } else {
      req.log.error({ err }, 'neočekávaná chyba')
      problem = new ProblemError(500, 'internal')
    }
    const { locale, body } = await render(req, problem)
    return reply.status(problem.status).header('Content-Language', locale).type('application/problem+json').send(body)
  })
  app.setNotFoundHandler(async (req, reply) => {
    const { locale, body } = await render(req, problems.notFound())
    return reply.status(404).header('Content-Language', locale).type('application/problem+json').send(body)
  })

  const handlers = new Map<string, { module: ModuleDefinition; fn: (ctx: RequestContext) => Promise<HandlerResult> }>()
  for (const m of deps.modules) {
    for (const [id, fn] of Object.entries(m.operations)) {
      if (!deps.contract.operations.has(id)) throw new Error(`Modul ${m.id} implementuje operaci ${id}, která není v kontraktu`)
      if (handlers.has(id)) throw new Error(`Operaci ${id} implementují dva moduly`)
      handlers.set(id, { module: m, fn })
    }
  }

  for (const [id, { module, fn }] of handlers) {
    const op = deps.contract.operations.get(id)!
    app.route({
      method: op.method.toUpperCase() as 'GET',
      url: op.routePath,
      handler: async (req, reply) => {
        const started = performance.now()
        const result = await handleAuditingDenied(deps, module, op, fn, req)
        deps.metrics?.observe(op.operationId, result.status, performance.now() - started)
        for (const [k, v] of Object.entries(result.headers ?? {})) reply.header(k, v)
        reply.status(result.status)
        const type = result.headers?.['Content-Type'] ?? 'application/json'
        return result.body === undefined ? reply.send() : reply.type(type).send(result.body)
      },
    })
  }
  return app
}

// Odmítnutí 403 přihlášeného uživatele se zapíše do auditu mimo transakci operace, aby ho rollback nevrátil (ADR-149).
// Audit nenese tělo požadavku, jen operaci, názvy chybějících oprávnění a id korelace. 401 se neaudituje.
async function handleAuditingDenied(
  deps: AppDeps,
  module: ModuleDefinition,
  op: Operation,
  fn: (ctx: RequestContext) => Promise<HandlerResult>,
  req: FastifyRequest,
): Promise<HandlerResult> {
  try {
    return await handle(deps, module, op, fn, req)
  } catch (err) {
    const actor = requestUser.get(req)
    if (!(err instanceof ProblemError) || err.status !== 403 || !actor) throw err
    try {
      const rule = op.auditDenied
      // Id záznamu jde do auditu jen tehdy, když projde schématem parametru z kontraktu.
      const raw = rule ? (req.params as Record<string, unknown>)[rule.entityParam] : undefined
      const valid = rule && raw !== undefined && !deps.contract.validateParams(op.operationId, 'path', req.params as Record<string, unknown>).some((e) => e.field === rule.entityParam)
      await writeAudit(deps.db, {
        actorType: 'user',
        actorId: actor,
        action: rule?.action ?? 'permission.denied',
        outcome: 'denied',
        entityType: rule?.entityType ?? 'operation',
        entityId: rule ? (valid ? String(raw) : null) : op.operationId,
        changedFields: err.missing,
        correlationId: String(req.id),
      })
    } catch (auditErr) {
      req.log.error({ err: auditErr }, 'zápis auditu odmítnutí selhal')
      if (op.auditDenied) throw problems.auditUnavailable()
    }
    throw err
  }
}

async function handle(
  deps: AppDeps,
  module: ModuleDefinition,
  op: Operation,
  fn: (ctx: RequestContext) => Promise<HandlerResult>,
  req: FastifyRequest,
): Promise<HandlerResult> {
  const user = await deps.authenticate(header(req, 'authorization'))
  const principal = await deps.permissions.principal(user)
  requestUser.set(req, principal.id)
  await deps.users?.touch(principal)
  deps.permissions.authorize(op, principal)

  const params = { ...(req.params as Record<string, unknown>) }
  const query = { ...(req.query as Record<string, unknown>) }
  const errors = [
    ...deps.contract.validateParams(op.operationId, 'path', params),
    ...deps.contract.validateParams(op.operationId, 'query', query),
  ]
  const headers: Record<string, unknown> = {}
  for (const p of op.parameters.filter((p) => p.in === 'header')) {
    const value = header(req, p.name)
    if (value) headers[p.name] = value
    else if (p.required) errors.push({ field: p.name, message: msg('api.platform.povinna_hlavicka') })
  }
  errors.push(...deps.contract.validateParams(op.operationId, 'header', headers))
  if (op.bodySchema) {
    if (req.body === undefined) errors.push({ field: '(tělo)', message: msg('api.platform.povinne_telo') })
    else errors.push(...deps.contract.validateBody(op.operationId, req.body))
  }
  if (errors.length) throw problems.validation(errors)

  const base = {
    op,
    principal,
    params,
    query,
    body: req.body,
    ifMatch: parseIfMatch(header(req, 'if-match')),
    correlationId: String(req.id),
    events: deps.events,
    policies: deps.policies,
    knownUser: (id: string) => knownUser(deps.db, deps.permissions, id),
    roleHas: (role: string, permission: string) => deps.permissions.roleHas(role, permission),
    snapshotPolicies: (processType: string) => deps.contract.snapshotPolicies(processType),
    policyCatalog: { keys: deps.contract.policyKeys(), defaultOf: (key: string) => deps.contract.policyDefault(key) },
    permissionCatalog: deps.contract.permissions,
    queryParams: {
      names: (operationId: string) => (deps.contract.operations.get(operationId)?.parameters ?? []).filter((p) => p.in === 'query').map((p) => p.name),
      validate: (operationId: string, values: Record<string, unknown>) => deps.contract.validateParams(operationId, 'query', values),
    },
  }
  const mergeParticipants = (ctx: RequestContext) => async (entity: 'account' | 'contact' | 'lead', mergedId: string, survivorId: string) => {
    for (const m of deps.modules) if (m.mergeParticipant) await m.mergeParticipant(ctx, entity, mergedId, survivorId)
  }
  const scopeAllowed = (db: Db | Tx) => async (entityType: string, id: string) => {
    if (!op.scopeException) return false
    for (const m of deps.modules) {
      if (m.scopeExceptions && (await m.scopeExceptions(db, principal, entityType, id))) {
        await writeAudit(db, {
          actorType: 'user',
          actorId: principal.id,
          action: 'scope_exception.access',
          entityType,
          entityId: id,
          changedFields: [],
          correlationId: base.correlationId,
        })
        return true
      }
    }
    return false
  }
  const withMerge = (ctx: Omit<RequestContext, 'mergeParticipants' | 'visibleOwners'>): RequestContext => {
    const full = ctx as RequestContext
    full.visibleOwners = async () => visibleOwners(full.db, principal, await deps.policies.today(), deps.ports.get(teamMembershipPort))
    full.mergeParticipants = mergeParticipants(full)
    return full
  }
  if (op.method === 'get') return localized(deps, req, principal.id, await fn(withMerge({ ...base, db: deps.db, scopeAllowed: scopeAllowed(deps.db) })))

  const key = header(req, 'idempotency-key')
  return deps.db.transaction().execute(async (tx) => {
    const k = key ? { userId: principal.id, operationId: op.operationId, key } : null
    if (k) {
      const hash = requestHash({ params, query, body: req.body ?? null, ifMatch: base.ifMatch })
      const replay = await reserve(tx, { ...k, hash })
      if (replay) return { ...replay, headers: { ...replay.headers, 'Idempotent-Replayed': 'true' } }
    }
    const result = await localized(deps, req, principal.id, await fn(withMerge({ ...base, db: tx, scopeAllowed: scopeAllowed(tx) })))
    if (k) await store(tx, k, { status: result.status, body: result.body ?? null, headers: result.headers ?? {} })
    return result
  })
}

// Odpověď s chybou bez výjimky, například odmítnutá verze přílohy, která se musí zapsat. Přeloží se jako výjimka.
async function localized(deps: AppDeps, req: FastifyRequest, userId: string, result: HandlerResult): Promise<HandlerResult> {
  if (!(result.body instanceof ProblemError)) return result
  const locale = await deps.localization.locale(userId)
  return {
    ...result,
    body: result.body.toBody(await deps.localization.translator(locale), String(req.id)),
    headers: { ...result.headers, 'Content-Type': 'application/problem+json', 'Content-Language': locale },
  }
}
