import { randomUUID } from 'node:crypto'
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify'
import type { Contract, Operation } from './platform/contract.js'
import type { Db, Tx } from './platform/db.js'
import { TokenLifetimeRejected, type Authenticator } from './platform/auth.js'
import { teamMembershipPort, visibleOwners, type PermissionService } from './platform/permissions.js'
import type { EventWriter } from './platform/events.js'
import type { HandlerResult, ModuleDefinition, PortResolver, ReplayRef, RequestContext } from './platform/modules.js'
import { checkRegistry, type AnalyticsDb } from './platform/modules.js'
import { checkReportSources } from './platform/reports.js'
import { msg, ProblemError, problems, type Localization } from './platform/problem.js'
import { parseIfMatch } from './platform/http.js'
import { checkReplays, requestHash, reserve, store, storedHeaders, storedProblem, type StoredOutcome } from './platform/idempotency.js'
import type { Metrics } from './platform/metrics.js'
import type { PolicyReader } from './platform/policies.js'
import { knownUser, type UserRegistry } from './platform/users.js'
import { writeAudit } from './platform/audit.js'
import { bodyHash, checkInbound, inboundStorePort, type InboundReason, type InboundSource, type InboundStore } from './platform/inbound.js'
import type { Config } from './platform/config.js'
import { checkFeatures, type FeatureFlags } from './platform/features.js'
import { logError } from './platform/errors.js'
import { context, propagation, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace, type Context, type Span } from '@opentelemetry/api'
import { tracer, traceLogFields, type SpanAttributes } from './platform/tracing.js'
import type { InboundQuota } from './platform/quota.js'
import { DailyQuota } from './platform/quota-daily.js'
import { CustomFieldCache, activeUserIds, customFieldsContext, recordRefResolvers, type CustomEntity } from './platform/custom-fields.js'
import { validationRulesContext } from './platform/validation-rules.js'
import { clientPrincipal, INTEGRATION_DAILY_KEY, integrationClientsPort, rateLimitHeaders, runAsClient, type IntegrationClients } from './platform/integration-clients.js'
import type { Principal } from './platform/permissions.js'
import type { ReportLookup } from './platform/reports.js'

export type AppDeps = {
  contract: Contract
  db: Db
  authenticate: Authenticator
  permissions: PermissionService
  events: EventWriter
  policies: PolicyReader
  // Feature flagy a kill switch modulů (ADR-137).
  features: FeatureFlags
  users?: UserRegistry
  modules: ModuleDefinition[]
  ports: PortResolver
  metrics?: Metrics
  logLevel?: string
  localization: Localization
  // Host inbound a zapnuté zdroje (ADR-141).
  inbound: Config['inbound']
  // Příchozí kvóta na uživatele a pool (ADR-163).
  quota: InboundQuota
  // Cíl JSON logu místo standardního výstupu, jen pro testy.
  logStream?: { write(line: string): void }
  // Pool pro dotazy reportů (ADR-185). Bez něj reporty čtou z primární databáze přes db.
  analytics?: AnalyticsDb
  // Cache metadat vlastních polí, kterou zneplatňuje posluchač změn nastavení (ADR-136, ADR-197). Bez ní vlastní cache instance.
  customFields?: CustomFieldCache
}

// Nejdelší validationToken, který se odrazí zpět (Graph). Návrh 1024 znaků čeká na ověření v dokumentaci Graph.
const MAX_VALIDATION_TOKEN = 1024

type RouteConfig = { inbound?: boolean; operationId?: string }

// Operace v metrikách pro požadavek mimo trasy kontraktu.
export const UNMATCHED_OPERATION = 'unmatched'

// Span požadavku API a jeho kontext. Obsluha operace běží v tomto kontextu, takže dotazy do Postgresu a odchozí HTTP
// jsou jeho potomci (docs/provoz/observabilita-slo.md).
const requestTraces = new WeakMap<FastifyRequest, { span: Span; ctx: Context }>()
const inRequestContext = <T>(req: FastifyRequest, fn: () => Promise<T>): Promise<T> => context.with(requestTraces.get(req)?.ctx ?? context.active(), fn)

// Typ problému odpovědi pro metriku požadavků (slug ProblemError). Zapisuje se při sestavení chybové odpovědi.
const responseProblem = new WeakMap<FastifyRequest, string>()

// Přihlášený uživatel požadavku pro jazyk chybové odpovědi.
const requestUser = new WeakMap<FastifyRequest, string>()
// Požadavek integračního klienta: aktér auditu odmítnutí je client (ADR-214).
const requestClient = new WeakSet<FastifyRequest>()
// Hlavičky stavu kvóty integračního klienta, které nese každá jeho odpověď včetně chyb (ADR-216).
const quotaHeaders = new WeakMap<FastifyRequest, Record<string, string>>()

// Integrační klienti z registru modulu integrations přes volitelný port platformy (ADR-214). Bez implementace v registru
// každý token účtu služby odmítne s 401 (fail-closed).
function integrationClientsOf(deps: AppDeps): { clients: IntegrationClients; module: string } | null {
  if (!deps.modules.some((m) => (m.implements ?? []).some((b) => b.port.id === integrationClientsPort.id))) return null
  return { clients: deps.ports.get(integrationClientsPort), module: deps.ports.implementer(integrationClientsPort) }
}

const header = (req: FastifyRequest, name: string): string | undefined => {
  const v = req.headers[name.toLowerCase()]
  return Array.isArray(v) ? v[0] : v
}

export async function buildApp(input: AppDeps): Promise<FastifyInstance> {
  // Pool reportů je jeden na instanci aplikace (pod), bez samostatného poolu primární databáze (ADR-185, ADR-191).
  const deps: AppDeps = { ...input, analytics: input.analytics ?? { db: input.db, replica: false, poolMax: DEFAULT_REPORTS_POOL_MAX }, customFields: input.customFields ?? new CustomFieldCache(input.db) }
  const dailyQuota = new DailyQuota({ db: deps.db, policies: deps.policies, ...(deps.metrics ? { metrics: deps.metrics } : {}) })
  const registryErrors = [
    ...checkRegistry(deps.modules),
    ...checkInbound(deps.contract, deps.modules, deps.inbound),
    ...checkFeatures(deps.modules, deps.contract.featureCatalog, deps.contract.capabilities),
    ...checkReplays(deps.contract, deps.modules),
    ...checkReportSources(deps.contract.reportCatalog, deps.modules),
  ]
  const flagModules = deps.features.definitions.filter((d) => d.kind === 'module').map((d) => d.moduleId).sort().join()
  if (flagModules !== deps.modules.map((m) => m.id).sort().join()) registryErrors.push('služba feature flagů nemá kill switch právě pro moduly registru')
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
      // Id stopy a spanu v logu z aktivního spanu, například u relay a plánovače. Logger požadavku je má v bindings
      // od začátku požadavku, proto se nepřidávají podruhé.
      mixin: (_obj, _level, logger) => ('trace_id' in logger.bindings() ? {} : traceLogFields()),
      ...(deps.logStream ? { stream: deps.logStream } : {}),
    },
    // Id požadavku je correlation_id v auditu a událostech, proto ho volí server, ne klient.
    // Id z ingressu nebo od klienta zůstane v logu zvlášť, aby šlo požadavek dohledat.
    genReqId: () => randomUUID(),
    exposeHeadRoutes: false,
    bodyLimit: 1024 * 1024,
  })

  // Span požadavku s rodičem z hlavičky traceparent (W3C). Název a atributy jen ze šablony trasy kontraktu, ne z URL,
  // dotazu, těla ani hlaviček. Id korelace je id požadavku, které volí server (ADR-130).
  app.addHook('onRequest', async (req, reply) => {
    const parent = propagation.extract(ROOT_CONTEXT, req.headers)
    const route = req.routeOptions.url
    const operationId = (req.routeOptions.config as RouteConfig | undefined)?.operationId
    const attributes: SpanAttributes = {
      'http.request.method': req.method,
      'url.scheme': req.protocol,
      'network.protocol.version': req.raw.httpVersion,
      'crm.correlation_id': String(req.id),
    }
    if (route) attributes['http.route'] = route
    if (operationId) attributes['crm.operation_id'] = operationId
    const span = tracer().startSpan(route ? `${req.method} ${route}` : req.method, { kind: SpanKind.SERVER, attributes }, parent)
    requestTraces.set(req, { span, ctx: trace.setSpan(parent, span) })
    req.log = req.log.child(traceLogFields(span))
    reply.log = req.log
  })
  const endRequestSpan = (req: FastifyRequest, status: number | null) => {
    const t = requestTraces.get(req)
    if (!t) return
    requestTraces.delete(req)
    const problem = responseProblem.get(req)
    if (problem) t.span.setAttribute('crm.problem', problem)
    if (status === null) {
      t.span.setAttribute('error.type', 'aborted')
      t.span.setStatus({ code: SpanStatusCode.ERROR })
    } else {
      t.span.setAttribute('http.response.status_code', status)
      if (status >= 500) {
        t.span.setAttribute('error.type', problem ?? String(status))
        t.span.setStatus({ code: SpanStatusCode.ERROR })
      }
    }
    t.span.end()
  }
  app.addHook('onRequestAbort', async (req) => endRequestSpan(req, null))

  // Hlavičky RateLimit-Policy a RateLimit u každé odpovědi integračnímu klientovi, i chybové (ADR-216).
  app.addHook('onSend', async (req, reply) => {
    const h = quotaHeaders.get(req)
    if (h) for (const [k, v] of Object.entries(h)) reply.header(k, v)
  })

  app.addHook('onRequest', async (req) => {
    const given = req.headers['x-request-id']
    if (typeof given === 'string' && /^[A-Za-z0-9._-]{1,100}$/.test(given)) req.log = req.log.child({ client_request_id: given })
  })

  // Host inbound obsluhuje jen inbound operace a inbound operace jen host inbound (ADR-141). Jinak se chovají jako neexistující trasa.
  const inboundHost = deps.inbound.host
  app.addHook('onRequest', async (req) => {
    const onInbound = (header(req, 'host') ?? '').toLowerCase().replace(/:\d+$/, '') === inboundHost
    const route = req.routeOptions.config as RouteConfig | undefined
    const isInbound = route?.inbound === true
    if (isInbound && !onInbound) deps.metrics?.observeInbound(route.operationId ?? 'unknown', 'rejected', 'wrong_host')
    if (isInbound !== onInbound) throw problems.notFound()
  })

  // Metrika každé odpovědi včetně chyb vyhozených výjimkou, odmítnutí 401 a 403 a neexistujících tras. Bez toho by
  // chyby 5xx v metrice chyběly a SLO dostupnosti by je nevidělo. Doba je od přijetí požadavku do odeslání odpovědi.
  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions.config as RouteConfig | undefined
    deps.metrics?.observe(route?.operationId ?? UNMATCHED_OPERATION, reply.statusCode, reply.elapsedTime, responseProblem.get(req))
    endRequestSpan(req, reply.statusCode)
  })

  // Každá trasa musí být operací kontraktu, jinak start skončí (ADR-94).
  const allowed = new Set([...deps.contract.operations.values()].map((o) => `${o.method.toUpperCase()} ${o.routePath}`))
  app.addHook('onRoute', (route) => {
    for (const m of [route.method].flat()) {
      if (!allowed.has(`${m} ${route.url}`)) throw new Error(`Trasa ${m} ${route.url} není v kontraktu`)
    }
  })

  const render = (req: FastifyRequest, problem: ProblemError) => renderProblem(deps, req, problem)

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
    // Chyby platformy na inbound trase (příliš velké tělo, nepodporovaný typ) se počítají jako odmítnuté.
    const route = req.routeOptions?.config as RouteConfig | undefined
    if (route?.inbound && !(err instanceof ProblemError)) deps.metrics?.observeInbound(route.operationId ?? 'unknown', 'rejected', problem.status === 413 ? 'too_large' : 'invalid_body')
    const { locale, body } = await render(req, problem)
    for (const [k, v] of Object.entries(problem.headers)) reply.header(k, v)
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
      config: { operationId: op.operationId } satisfies RouteConfig,
      handler: async (req, reply) => {
        const result = await inRequestContext(req, () => handleAuditingDenied(deps, dailyQuota, module, op, fn, req))
        for (const [k, v] of Object.entries(result.headers ?? {})) reply.header(k, v)
        reply.status(result.status)
        const type = result.headers?.['Content-Type'] ?? 'application/json'
        return result.body === undefined ? reply.send() : reply.type(type).send(result.body)
      },
    })
  }

  // Inbound operace mají vlastní zapouzdřený kontext s parserem, který vrací surové bajty (ADR-141).
  // Ověřovač podpisu tak pracuje s tělem tak, jak přišlo, a JSON se parsuje až po ověření.
  const verifiers = new Map<string, InboundSource>(deps.modules.flatMap((m) => m.inboundVerifiers ?? []).map((v) => [v.operationId, v]))
  await app.register(async (scope) => {
    scope.removeContentTypeParser(['application/json', 'text/plain'])
    scope.addContentTypeParser(['application/json', 'text/plain'], { parseAs: 'buffer', bodyLimit: deps.inbound.bodyLimitBytes }, (_req, body, done) => done(null, body))
    for (const op of deps.contract.operations.values()) {
      if (!op.inbound) continue
      const source = verifiers.get(op.operationId)!
      const store = deps.ports.get(inboundStorePort)
      scope.route({
        method: op.method.toUpperCase() as 'POST',
        url: op.routePath,
        bodyLimit: deps.inbound.bodyLimitBytes,
        config: { inbound: true, operationId: op.operationId } satisfies RouteConfig,
        handler: async (req, reply) => {
          const out = await inRequestContext(req, () => handleInbound(deps, op, source, store, req)).catch((err) => {
            deps.metrics?.observeInbound(op.operationId, 'error', 'internal')
            throw err
          })
          for (const [k, v] of Object.entries(out.headers ?? {})) reply.header(k, v)
          return reply.status(out.status).type(out.type).send(out.body)
        },
      })
    }
  })
  return app
}

async function renderProblem(deps: AppDeps, req: FastifyRequest, problem: ProblemError) {
  responseProblem.set(req, problem.slug)
  const locale = await deps.localization.locale(requestUser.get(req) ?? null, header(req, 'accept-language'))
  return { locale, body: problem.toBody(await deps.localization.translator(locale), String(req.id)) }
}

type InboundOutcome = { status: number; type: string; body: unknown; headers?: Record<string, string> }

// Příchozí webhook bez tokenu: podpis nad surovým tělem, teprve potom parsování, uložení a 202 (ADR-25, ADR-141).
// Tělo ani hodnota podpisu se neloguje a do metriky jde jen kód důvodu.
async function handleInbound(deps: AppDeps, op: Operation, src: InboundSource, store: InboundStore, req: FastifyRequest): Promise<InboundOutcome> {
  const reject = async (problem: ProblemError, reason: InboundReason): Promise<InboundOutcome> => {
    deps.metrics?.observeInbound(op.operationId, 'rejected', reason)
    req.log.warn({ operation: op.operationId, reason }, 'příchozí požadavek odmítnut')
    const { locale, body } = await renderProblem(deps, req, problem)
    return { status: problem.status, type: 'application/problem+json', body, headers: { 'Content-Language': locale } }
  }
  const unverified = () => new ProblemError(401, 'unauthorized', msg('api.inbound.neoverena_zadost'))

  if (!deps.inbound.sources.includes(src.source)) {
    return reject(src.disabledStatus === 404 ? problems.notFound() : unverified(), 'source_disabled')
  }
  const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
  const query = { ...(req.query as Record<string, unknown>) }

  // Ověření odběru Graph: odpověď jen text, omezené délky, bez uložení.
  if (src.validationToken && typeof query.validationToken === 'string' && rawBody.length === 0) {
    if (query.validationToken.length > MAX_VALIDATION_TOKEN) return reject(new ProblemError(413, 'too-large', msg('api.inbound.telo_prilis_velke')), 'too_large')
    deps.metrics?.observeInbound(op.operationId, 'accepted', 'validation_token')
    return { status: 200, type: 'text/plain', body: query.validationToken, headers: { 'X-Content-Type-Options': 'nosniff' } }
  }

  const headers: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = Array.isArray(v) ? v[0] : v
  let verdict
  try {
    verdict = src.verify({
      operationId: op.operationId,
      rawBody,
      headers,
      query,
      now: new Date(),
      secrets: deps.inbound.secrets[src.source] ?? [],
      toleranceSeconds: src.usesTimestamp ? await deps.policies.get<number>('inbound_timestamp_tolerance_seconds') : 0,
    })
  } catch {
    // Chyba ověřovače je neověřený požadavek, ne důvod ke zpracování.
    verdict = { ok: false as const, reason: 'bad_signature' as const }
  }
  if (!verdict.ok) return reject(verdict.reason === 'source_disabled' && src.disabledStatus === 404 ? problems.notFound() : unverified(), verdict.reason)

  let body: unknown
  try {
    body = verdict.body !== undefined ? verdict.body : rawBody.length ? JSON.parse(rawBody.toString('utf8')) : undefined
  } catch {
    return reject(problems.validation([{ field: '(tělo)', message: msg('api.platform.neplatny_format_pozadavku') }]), 'invalid_body')
  }
  const errors = [...deps.contract.validateParams(op.operationId, 'query', query)]
  const headerValues: Record<string, unknown> = {}
  for (const p of op.parameters.filter((p) => p.in === 'header')) {
    const value = headers[p.name.toLowerCase()]
    if (value) headerValues[p.name] = value
    else if (p.required) errors.push({ field: p.name, message: msg('api.platform.povinna_hlavicka') })
  }
  errors.push(...deps.contract.validateParams(op.operationId, 'header', headerValues))
  if (op.bodySchema) {
    if (body === undefined) errors.push({ field: '(tělo)', message: msg('api.platform.povinne_telo') })
    else errors.push(...deps.contract.validateBody(op.operationId, body))
  }
  if (errors.length) return reject(problems.validation(errors), 'invalid_body')

  if (verdict.dropped) {
    await writeAudit(deps.db, { actorType: 'integration', actorId: null, action: 'inbound.item_rejected', entityType: 'inbound_source', entityId: null, changedFields: [src.source], reason: `count=${verdict.dropped}`, correlationId: String(req.id) })
  }
  if (verdict.store === false) {
    deps.metrics?.observeInbound(op.operationId, 'accepted', 'nothing_to_store')
    return { status: 202, type: 'application/json', body: { accepted: false, duplicate: false } }
  }
  // Uloží se i tehdy, když je vypnutý konektor, který zdroj zpracovává. Zpracování počká v inboxu, dokud se konektor
  // nezapne, odmítnutí by vedlo ke ztrátě dat (ADR-155).
  const { extract, senderEventId } = src.extract(body, headers)
  const stored = await deps.db.transaction().execute((tx) =>
    store({ tx, events: deps.events, source: src.source, operationId: op.operationId, bodyHash: bodyHash(rawBody), senderEventId, extract, correlationId: String(req.id) }),
  )
  deps.metrics?.observeInbound(op.operationId, stored.duplicate ? 'duplicate' : 'accepted', 'none')
  return { status: 202, type: 'application/json', body: { accepted: true, duplicate: stored.duplicate, event_id: stored.id } }
}

// Odmítnutý token s příliš dlouhou platností se započítá a zapíše do auditu bez osobních údajů, jen s id uživatele
// z tokenu, operací a id korelace (ADR-156). Selhání auditu odmítnutí 401 nezmění, jen se zaloguje.
async function auditTokenRejected(deps: AppDeps, op: Operation, req: FastifyRequest, err: TokenLifetimeRejected) {
  deps.metrics?.accessTokenRejected()
  try {
    await writeAudit(deps.db, {
      actorType: 'user',
      actorId: err.subject,
      action: 'auth.token_rejected',
      outcome: 'denied',
      entityType: 'operation',
      entityId: op.operationId,
      changedFields: [],
      reason: 'token_lifetime',
      correlationId: String(req.id),
    })
  } catch (auditErr) {
    req.log.error({ err: auditErr }, 'zápis auditu odmítnutého tokenu selhal')
  }
}

// Odmítnutí 403 přihlášeného uživatele se zapíše do auditu mimo transakci operace, aby ho rollback nevrátil (ADR-149).
// Audit nenese tělo požadavku, jen operaci, názvy chybějících oprávnění a id korelace. 401 se neaudituje.
async function handleAuditingDenied(
  deps: AppDeps,
  dailyQuota: DailyQuota,
  module: ModuleDefinition,
  op: Operation,
  fn: (ctx: RequestContext) => Promise<HandlerResult>,
  req: FastifyRequest,
): Promise<HandlerResult> {
  try {
    return await handle(deps, dailyQuota, module, op, fn, req)
  } catch (err) {
    if (err instanceof TokenLifetimeRejected) await auditTokenRejected(deps, op, req, err)
    const actor = requestUser.get(req)
    if (!(err instanceof ProblemError) || err.status !== 403 || !actor) throw err
    if (err.audited) throw err
    try {
      const rule = op.auditDenied
      // Id záznamu jde do auditu jen tehdy, když projde schématem parametru z kontraktu.
      const raw = rule ? (req.params as Record<string, unknown>)[rule.entityParam] : undefined
      const valid = rule && raw !== undefined && !deps.contract.validateParams(op.operationId, 'path', req.params as Record<string, unknown>).some((e) => e.field === rule.entityParam)
      await writeAudit(deps.db, {
        actorType: requestClient.has(req) ? 'client' : 'user',
        actorId: actor,
        action: rule?.action ?? 'permission.denied',
        outcome: 'denied',
        entityType: rule?.entityType ?? 'operation',
        entityId: rule ? (valid ? String(raw) : null) : op.operationId,
        changedFields: err.missing,
        reason: err.auditReason,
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
  dailyQuota: DailyQuota,
  module: ModuleDefinition,
  op: Operation,
  fn: (ctx: RequestContext) => Promise<HandlerResult>,
  req: FastifyRequest,
): Promise<HandlerResult> {
  const user = await deps.authenticate(header(req, 'authorization'))
  requestUser.set(req, user.id)
  const integration = integrationClientsOf(deps)
  const resolution = integration ? await integration.clients.resolve(deps.db, user) : user.serviceClientId ? { kind: 'unknown' as const, clientId: user.serviceClientId } : { kind: 'user' as const }
  let principal: Principal
  if (resolution.kind === 'user') {
    // Kvóta hned po ověření tokenu, před načtením principála, zápisem users.touch, autorizací a auditem 403. Zahlcení tak
    // nezapisuje do databáze, ani když jde o odmítnuté požadavky, a 429 vzniká před rezervací klíče idempotence (ADR-163).
    const decision = await deps.quota.check(user, op.quotaCost)
    if (!decision.allowed) throw problems.rateLimited(decision.retryAfterSeconds)
    principal = await deps.permissions.principal(user)
    requestUser.set(req, principal.id)
    await deps.users?.touch(principal)
  } else {
    principal = await clientRequest(deps, dailyQuota, integration, resolution, user, op, req)
  }
  deps.permissions.authorize(op, principal)
  if (principal.kind === 'client') return runAsClient(principal.id, () => afterAuthorize(principal))
  return afterAuthorize(principal)

  async function afterAuthorize(principal: Principal): Promise<HandlerResult> {
    // Kill switch (ADR-137): po ověření tokenu a oprávnění, aby odpověď nic neprozradila nepřihlášenému,
    // a před validací a transakcí, takže se nerezervuje klíč idempotence a opakování po zapnutí projde.
    if (!(await deps.features.moduleEnabled(module.id))) throw problems.moduleDisabled(module.id)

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
      if (req.body === undefined) {
        if (op.bodyRequired) errors.push({ field: '(tělo)', message: msg('api.platform.povinne_telo') })
      } else errors.push(...deps.contract.validateBody(op.operationId, req.body))
    }
    if (errors.length) throw problems.validation(errors)

    // Přijetí k operaci s omezeným zdrojem podu (ADR-191) až po validaci a před transakcí, aby čekání na pool reportů
    // nedrželo spojení hlavního poolu a neplatný požadavek nečekal.
    const analytics = deps.analytics!
    const admit = module.admission?.[op.operationId]
    const release = admit ? await admit({ userId: principal.id, analytics, policies: deps.policies, metrics: deps.metrics ?? null }) : null
    try {
      return await execute()
    } finally {
      release?.()
    }

    async function execute(): Promise<HandlerResult> {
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
        features: { moduleEnabled: (id: string) => deps.features.moduleEnabled(id), featureEnabled: (key: string) => deps.features.featureEnabled(key), definitions: deps.features.definitions },
        knownUser: (id: string) => knownUser(deps.db, deps.permissions, id),
        roleHas: (role: string, permission: string) => deps.permissions.roleHas(role, permission),
        snapshotPolicies: (processType: string) => deps.contract.snapshotPolicies(processType),
        dailyQuota,
        reportCatalog: deps.contract.reportCatalog,
        recordFields: deps.contract.recordFields,
        analytics,
        localization: deps.localization,
        policyCatalog: { keys: deps.contract.policyKeys(), defaultOf: (key: string) => deps.contract.policyDefault(key), maxQuotaCost: deps.contract.maxQuotaCost },
        permissionCatalog: deps.contract.permissions,
        integrationPermissions: deps.contract.integrationPermissions,
        queryParams: {
          names: (operationId: string) => (deps.contract.operations.get(operationId)?.parameters ?? []).filter((p) => p.in === 'query').map((p) => p.name),
          validate: (operationId: string, values: Record<string, unknown>) => deps.contract.validateParams(operationId, 'query', values),
        },
      }
      const mergeParticipants = (ctx: RequestContext) => async (entity: 'account' | 'contact' | 'lead', mergedId: string, survivorId: string) => {
        for (const m of deps.modules) if (m.mergeParticipant) await m.mergeParticipant(ctx, entity, mergedId, survivorId)
      }
      const scopeAllowed = (db: Db | Tx, forOp: Operation = op) => async (entityType: string, id: string) => {
        if (!forOp.scopeException) return false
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
      // Entity, jejichž custom obsluha ověřila (ADR-196).
      const prepared = new Set<CustomEntity>()
      // Entity, jejichž validační pravidla obsluha vyhodnotila (ADR-201).
      const checked = new Set<CustomEntity>()
      const withMerge = (ctx: Omit<RequestContext, 'mergeParticipants' | 'visibleOwners' | 'customFields' | 'validationRules' | 'asOperation'>): RequestContext => {
        const full = ctx as RequestContext
        full.visibleOwners = async () => visibleOwners(full.db, principal, await deps.policies.today(), deps.ports.get(teamMembershipPort))
        full.mergeParticipants = mergeParticipants(full)
        const refs = recordRefResolvers(lookupsOf(deps.modules), full.db, principal, full.visibleOwners)
        full.customFields = customFieldsContext(deps.customFields!, { db: full.db, policies: deps.policies, records: refs.records, users: (ids) => activeUserIds(full.db, ids), labels: refs.labels, actorId: principal.id, writerClientId: principal.kind === 'client' ? principal.id : null }, prepared)
        full.validationRules = validationRulesContext({ db: full.db, policies: deps.policies, catalog: deps.contract.recordFields, locale: () => deps.localization.locale(principal.id) }, checked)
        // Odvozený kontext vychází z kontextu, na kterém se metoda volá, aby zůstaly jeho úpravy, například čtení oprávnění rolí v transakci importu.
        full.asOperation = function (this: RequestContext | undefined, operationId, input) {
          const from = this ?? full
          const other = deps.contract.operations.get(operationId)
          if (!other || other.inbound) throw new Error(`Operace ${operationId} není v kontraktu`)
          deps.permissions.authorize(other, principal)
          if (other.bodySchema && input.body !== undefined) {
            const errors = deps.contract.validateBody(operationId, input.body)
            if (errors.length) throw problems.validation(errors)
          }
          return { ...from, op: other, params: input.params ?? {}, query: {}, body: input.body, ifMatch: input.ifMatch ?? null }
        }
        return full
      }
      // Operace s x-custom-fields nesmí uložit custom bez ověření podle metadat. Chyba vrátí transakci a odpoví 500 (ADR-196).
      const requirePrepared = () => {
        const cf = op.customFields
        const body = req.body as { custom?: unknown } | undefined
        if (cf && body && typeof body === 'object' && body.custom !== undefined && !prepared.has(cf.entity)) {
          throw new Error(`Operace ${op.operationId} neověřila vlastní pole ${cf.entity}`)
        }
        // Uživatelský zápis s x-validation-rules musí pravidla vyhodnotit, jinak by je chyba obsluhy tiše obešla (ADR-201).
        const vr = op.validationRules
        if (vr && !checked.has(vr.entity)) throw new Error(`Operace ${op.operationId} nevyhodnotila validační pravidla ${vr.entity}`)
      }
      if (op.method === 'get') return localized(deps, req, principal.id, await fn(withMerge({ ...base, db: deps.db, scopeAllowed: scopeAllowed(deps.db) })))

      // Klíč idempotence platí jen u operací, které ho kontrakt deklaruje. U ostatních se hlavička nepoužije.
      const spec = module.replays?.[op.operationId]
      const key = op.parameters.some((p) => p.in === 'header' && p.name === 'Idempotency-Key') ? header(req, 'idempotency-key') : undefined
      return deps.db.transaction().execute(async (tx) => {
        const k = key ? { userId: principal.id, operationId: op.operationId, key } : null
        if (k) {
          const hash = requestHash({ params, query, body: req.body ?? null, ifMatch: base.ifMatch })
          const stored = await reserve(tx, { ...k, hash })
          if (stored) return replayed(await replay(stored))
        }
        const result = await fn(withMerge({ ...base, db: tx, scopeAllowed: scopeAllowed(tx) }))
        if (result.status < 400) requirePrepared()
        if (k) {
          // checkReplays při startu zaručuje opakování každé operace s klíčem idempotence (ADR-142).
          const headers = storedHeaders(op.responseHeaders[String(result.status)] ?? [], result.headers)
          if (result.body instanceof ProblemError) await store(tx, k, { status: result.status, headers, problem: result.body })
          else await store(tx, k, { status: result.status, headers, ref: spec!.ref(result.body) })
        }
        return localized(deps, req, principal.id, result)

        // Opakování vrátí uložený stavový kód a aktuální stav záznamu přes čtení modulu v téže transakci, se stejným
        // uživatelem, oprávněním a rozsahem dat. Záznam mimo rozsah dat dá 404. Chybová odpověď se sestaví z typu
        // a klíče textu a přeloží do aktuálního jazyka uživatele (ADR-142).
        async function replay(stored: StoredOutcome): Promise<HandlerResult> {
          if (stored.kind === 'legacy') return { status: stored.status, body: stored.body, headers: stored.headers }
          if (stored.kind === 'problem') {
            return localized(deps, req, principal.id, { status: stored.status, body: storedProblem(stored), headers: stored.headers })
          }
          let current: HandlerResult
          try {
            current = await readCurrent(stored.ref)
          } catch (err) {
            if (err instanceof ProblemError && err.status === 404) return localized(deps, req, principal.id, { status: 404, body: err })
            throw err
          }
          if (current.status === 404 || current.body instanceof ProblemError) return localized(deps, req, principal.id, current)
          const etag = current.headers?.ETag
          return {
            status: stored.status,
            body: spec!.compose ? spec!.compose(current.body, stored.ref) : current.body,
            headers: { ...stored.headers, ...(etag ? { ETag: etag } : {}) },
          }
        }

        async function readCurrent(ref: ReplayRef): Promise<HandlerResult> {
          const read = spec!.read
          if (typeof read !== 'string') return read(withMerge({ ...base, db: tx, scopeAllowed: scopeAllowed(tx) }), ref)
          const readOp = deps.contract.operations.get(read)!
          deps.permissions.authorize(readOp, principal)
          const readParams = { id: ref.resourceId }
          const readQuery: Record<string, unknown> = {}
          // Výchozí hodnoty parametrů dotazu čtecí operace doplní validace kontraktu.
          deps.contract.validateParams(read, 'query', readQuery)
          const ctx = withMerge({ ...base, op: readOp, params: readParams, query: readQuery, body: undefined, ifMatch: null, db: tx, scopeAllowed: scopeAllowed(tx, readOp) })
          return module.operations[read]!(ctx)
        }
      })
    }
  }
}

// Požadavek integračního klienta (ADR-214 až ADR-216). Neznámý klient nebo jiný účet služby vrací 401, pozastavený klient
// a klient neaktivního vlastníka 403, vše s auditem bez osobních údajů. Vypnutý modul integrations odmítne klienta 503.
// Kvóta klienta je bucket v poolu bulk podle id klienta s limity klienta nebo politik a denní strop požadavků.
async function clientRequest(
  deps: AppDeps,
  dailyQuota: DailyQuota,
  integration: { clients: IntegrationClients; module: string } | null,
  resolution: Exclude<Awaited<ReturnType<IntegrationClients['resolve']>>, { kind: 'user' }>,
  user: Parameters<IntegrationClients['resolve']>[1],
  op: Operation,
  req: FastifyRequest,
): Promise<Principal> {
  const correlationId = String(req.id)
  if (resolution.kind === 'unknown' || resolution.kind === 'subject_mismatch') {
    // Kvóta i u odmítnutého tokenu, aby zahlcení nezapisovalo audit bez omezení (ADR-163).
    const decision = await deps.quota.check(user, op.quotaCost)
    if (!decision.allowed) throw problems.rateLimited(decision.retryAfterSeconds)
    const clientId = resolution.kind === 'unknown' ? null : resolution.client.id
    try {
      await writeAudit(deps.db, { actorType: 'client', actorId: clientId, action: 'auth.client_rejected', outcome: 'denied', entityType: 'operation', entityId: op.operationId, changedFields: [], reason: resolution.kind === 'unknown' ? 'unknown_client' : 'subject_mismatch', correlationId })
    } catch (err) {
      req.log.error({ err }, 'zápis auditu odmítnutého klienta selhal')
    }
    deps.metrics?.integrationRejected(resolution.kind === 'unknown' ? 'unknown_client' : 'subject_mismatch')
    throw new ProblemError(401, 'unauthorized', msg('api.integrations.klient_neznamy'))
  }
  const client = resolution.client
  requestClient.add(req)
  requestUser.set(req, client.id)
  if (!integration || !(await deps.features.moduleEnabled(integration.module))) throw problems.moduleDisabled(integration?.module ?? 'integrations')
  const [perMinute, burst, daily] = await Promise.all([
    client.quotaPerMinute ?? deps.policies.get<number>('integration_quota_per_minute'),
    client.quotaBurst ?? deps.policies.get<number>('integration_quota_burst'),
    client.dailyLimit ?? deps.policies.get<number>('integration_daily_limit'),
  ])
  const bucket = { capacity: Math.max(burst, op.quotaCost), perSecond: perMinute / 60 }
  const decision = await deps.quota.checkClient(client.id, bucket, op.quotaCost)
  quotaHeaders.set(req, rateLimitHeaders(bucket, decision.remaining))
  if (!decision.allowed) throw problems.rateLimited(decision.retryAfterSeconds)
  const deny = async (reason: string, problem: ProblemError) => {
    await writeAudit(deps.db, { actorType: 'client', actorId: client.id, action: 'permission.denied', outcome: 'denied', entityType: 'operation', entityId: op.operationId, changedFields: [], reason, correlationId })
    deps.metrics?.integrationRejected(reason)
    problem.audited = true
    throw problem
  }
  if (client.status !== 'active') await deny('client_suspended', new ProblemError(403, 'integration-client-suspended', msg('api.integrations.klient_pozastaven')))
  if (!(await integration.clients.ownerActive(deps.db, client))) await deny('client_owner_inactive', new ProblemError(403, 'integration-client-suspended', msg('api.integrations.vlastnik_neaktivni')))
  // Denní strop požadavků klienta v Postgresu, počítá se každý požadavek po ověření a kvótě, i neúspěšný (ADR-216).
  const used = await dailyQuota.consumeOwn({ key: INTEGRATION_DAILY_KEY, subject: client.id, limit: daily })
  if (!used.allowed) await runAsClient(client.id, () => dailyQuota.reject(used, { actorId: client.id, operationId: op.operationId, correlationId }))
  await integration.clients.touch(deps.db, client, user.id)
  deps.metrics?.integrationRequest()
  const principal = clientPrincipal(client, user, deps.contract.integrationPermissions)
  if (!op.integrationAccess) {
    await deny('operation_not_integration', new ProblemError(403, 'integration-operation-forbidden', msg('api.integrations.operace_neni_pro_integrace')))
  }
  return principal
}

// Popisky záznamů podle druhu z registru modulů, pro odkazy vlastních polí (ADR-198).
const lookupCache = new WeakMap<ModuleDefinition[], Map<string, ReportLookup>>()
function lookupsOf(modules: ModuleDefinition[]): Map<string, ReportLookup> {
  let m = lookupCache.get(modules)
  if (!m) {
    m = new Map(modules.flatMap((x) => (x.reportLookups ?? []).map((l) => [l.kind, l] as const)))
    lookupCache.set(modules, m)
  }
  return m
}

// Velikost poolu reportů bez samostatného poolu, stejná jako výchozí REPORTS_POOL_MAX (ADR-185).
const DEFAULT_REPORTS_POOL_MAX = 3

const replayed = (r: HandlerResult): HandlerResult => ({ ...r, headers: { ...r.headers, 'Idempotent-Replayed': 'true' } })

// Odpověď s chybou bez výjimky, například odmítnutá verze přílohy, která se musí zapsat. Přeloží se jako výjimka.
async function localized(deps: AppDeps, req: FastifyRequest, userId: string, result: HandlerResult): Promise<HandlerResult> {
  if (!(result.body instanceof ProblemError)) return result
  responseProblem.set(req, result.body.slug)
  const locale = await deps.localization.locale(userId)
  return {
    ...result,
    body: result.body.toBody(await deps.localization.translator(locale), String(req.id)),
    headers: { ...result.headers, ...result.body.headers, 'Content-Type': 'application/problem+json', 'Content-Language': locale },
  }
}
