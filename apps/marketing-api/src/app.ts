import { randomUUID } from 'node:crypto'
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'
import type { Contract, Operation, RouteProcess } from './platform/contract.js'
import { resolveTenant, withTenant, type Db } from './platform/db.js'
import { TokenLifetimeRejected, type Authenticator } from './platform/auth.js'
import { authorize, permissionsFor } from './platform/permissions.js'
import { msg, ProblemError, problems } from './platform/problem.js'
import { parseIfMatch, parseMultipart, parseUrlEncoded } from './platform/http.js'
import { writeAudit } from './platform/audit.js'
import { storeInbox } from './platform/queue.js'
import type { Localization } from './platform/i18n.js'
import type { Metrics } from './platform/metrics.js'
import type { ApiContext, HandlerResult, ModuleDefinition, Principal, PublicContext } from './platform/modules.js'
import { checkRegistry } from './platform/modules.js'
import { escapeHtml, page, pageHeaders } from './platform/html.js'
import { logError } from './platform/errors.js'
import { context, propagation, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace, type Context, type Span } from '@opentelemetry/api'
import { tracer, traceLogFields, type SpanAttributes } from './platform/tracing.js'

// Aplikace jednoho procesu Marketingu (ADR-222, ADR-240). Proces registruje jen operace své role z kontraktu a každá
// trasa musí být operací kontraktu, jinak start skončí (ADR-94). Logy jsou bez osobních údajů: jen šablona trasy,
// žádná URL s tokenem, dotaz ani tělo.

export type AppDeps = {
  process: RouteProcess
  contract: Contract
  db: Db
  modules: ModuleDefinition[]
  localization: Localization
  metrics?: Metrics
  authenticate?: Authenticator
  logLevel?: string
  logStream?: { write(line: string): void }
  // Počet proxy před aplikací, jejichž X-Forwarded-For se věří (ingress). 0 v testech.
  trustProxyHops?: number
}

type RouteConfig = { operationId?: string }

// Span požadavku a jeho kontext (ADR-323). Obsluha operace běží v tomto kontextu, takže dotazy do Postgresu a odchozí
// HTTP jsou jeho potomci a zpráva zařazená do outboxu nebo brány odesílání nese jeho traceparent.
const requestTraces = new WeakMap<FastifyRequest, { span: Span; ctx: Context }>()
const traced =
  <R>(h: (req: FastifyRequest, reply: FastifyReply) => Promise<R>) =>
  (req: FastifyRequest, reply: FastifyReply): Promise<R> =>
    context.with(requestTraces.get(req)?.ctx ?? context.active(), () => h(req, reply))
// Typ problému chybové odpovědi pro span požadavku.
const responseProblem = new WeakMap<FastifyRequest, string>()

const header = (req: FastifyRequest, name: string): string | undefined => {
  const v = req.headers[name.toLowerCase()]
  return Array.isArray(v) ? v[0] : v
}

const lowerHeaders = (req: FastifyRequest): Record<string, string | undefined> => {
  const out: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(req.headers)) out[k.toLowerCase()] = Array.isArray(v) ? v[0] : v
  return out
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const errors = checkRegistry(deps.modules, deps.contract)
  if (errors.length) throw new Error(`Registr modulů Marketingu je neplatný:\n${errors.join('\n')}`)
  if (deps.process === 'api' && !deps.authenticate) throw new Error('Proces api potřebuje ověření tokenu')

  const app = Fastify({
    logger: {
      level: deps.logLevel ?? 'info',
      serializers: {
        req: (req) => ({ id: req.id, method: req.method, route: req.routeOptions?.url }),
        res: (res) => ({ statusCode: res.statusCode }),
        err: logError,
      },
      // Id stopy a spanu v logu z aktivního spanu. Logger požadavku je má v bindings od začátku požadavku.
      mixin: (_obj, _level, logger) => ('trace_id' in logger.bindings() ? {} : traceLogFields()),
      ...(deps.logStream ? { stream: deps.logStream } : {}),
    },
    genReqId: () => randomUUID(),
    exposeHeadRoutes: false,
    bodyLimit: 256 * 1024,
    trustProxy: (_address: string, hop: number) => hop < (deps.trustProxyHops ?? 0),
  })

  const ops = [...deps.contract.operations.values()].filter((o) => o.process === deps.process)
  const allowed = new Set(ops.map((o) => `${o.method.toUpperCase()} ${o.routePath}`))
  app.addHook('onRoute', (route) => {
    for (const m of [route.method].flat()) if (!allowed.has(`${m} ${route.url}`)) throw new Error(`Trasa ${m} ${route.url} není v kontraktu pro proces ${deps.process}`)
  })

  // Span požadavku s rodičem z hlavičky traceparent (W3C). Název a atributy jen ze šablony trasy kontraktu, ne z URL,
  // dotazu s tokenem, těla ani hlaviček. Id korelace je id požadavku, které volí server.
  app.addHook('onRequest', async (req, reply) => {
    const parent = propagation.extract(ROOT_CONTEXT, req.headers)
    const route = req.routeOptions.url
    const operationId = (req.routeOptions.config as RouteConfig | undefined)?.operationId
    const attributes: SpanAttributes = { 'http.request.method': req.method, 'url.scheme': req.protocol, 'network.protocol.version': req.raw.httpVersion, 'marketing.process': deps.process, 'marketing.correlation_id': String(req.id) }
    if (route) attributes['http.route'] = route
    if (operationId) attributes['marketing.operation_id'] = operationId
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
    if (problem) t.span.setAttribute('marketing.problem', problem)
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

  app.addHook('onResponse', async (req, reply) => {
    const operation = (req.routeOptions.config as RouteConfig | undefined)?.operationId ?? 'unmatched'
    deps.metrics?.httpRequests.inc({ process: deps.process, operation, status: String(reply.statusCode) })
    deps.metrics?.httpDuration.observe({ process: deps.process, operation }, reply.elapsedTime / 1000)
    endRequestSpan(req, reply.statusCode)
  })

  const opOf = (req: FastifyRequest) => {
    const id = (req.routeOptions?.config as RouteConfig | undefined)?.operationId
    return id ? deps.contract.operations.get(id) : undefined
  }

  const sendProblem = (req: FastifyRequest, reply: FastifyReply, problem: ProblemError) => {
    responseProblem.set(req, problem.slug)
    const locale = deps.localization.negotiate(header(req, 'accept-language'))
    const t = deps.localization.translator(locale)
    for (const [k, v] of Object.entries(problem.headers)) reply.header(k, v)
    const op = opOf(req)
    const format = op?.process === 'public' ? publicFormat(op, req) : 'json'
    if (format === 'html') {
      const body = problem.toBody(t)
      return reply
        .status(problem.status)
        .headers(pageHeaders())
        .header('Content-Language', locale)
        .type('text/html; charset=utf-8')
        .send(page({ lang: locale, title: body.title, body: `<p class="error">${escapeHtml(body.detail ?? body.title)}</p>` }))
    }
    if (format === 'text') return reply.status(problem.status).header('Content-Language', locale).type('text/plain; charset=utf-8').send(problem.toBody(t).title)
    return reply.status(problem.status).header('Content-Language', locale).type('application/problem+json').send(problem.toBody(t, String(req.id)))
  }

  app.setErrorHandler(async (err, req, reply) => {
    let problem: ProblemError
    if (err instanceof ProblemError) problem = err
    else if ((err as { code?: string }).code === 'FST_ERR_CTP_BODY_TOO_LARGE') problem = new ProblemError(413, 'too-large')
    else if ((err as { code?: string }).code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') problem = new ProblemError(415, 'unsupported-media-type')
    else if ((err as { statusCode?: number }).statusCode && (err as { statusCode: number }).statusCode < 500) problem = problems.validation([{ field: '(tělo)', message: msg('api.platform.neplatny_format_pozadavku') }])
    else {
      req.log.error({ err }, 'neočekávaná chyba')
      problem = new ProblemError(500, 'internal')
    }
    return sendProblem(req, reply, problem)
  })
  app.setNotFoundHandler(async (req, reply) => sendProblem(req, reply, problems.notFound()))

  const send = (reply: FastifyReply, r: HandlerResult) => {
    for (const [k, v] of Object.entries(r.headers ?? {})) reply.header(k, v)
    reply.status(r.status)
    if (r.body === undefined) return reply.send()
    return reply.type(r.type ?? 'application/json').send(r.body)
  }

  if (deps.process === 'api') registerApi(app, deps, ops, send)
  if (deps.process === 'public') await registerPublic(app, deps, ops, send)
  if (deps.process === 'inbound') await registerInbound(app, deps, ops)
  return app
}

function publicFormat(op: Operation, req: FastifyRequest): 'json' | 'html' | 'text' {
  if (op.publicFormat !== 'auto') return op.publicFormat
  return (header(req, 'content-type') ?? '').startsWith('application/json') ? 'json' : 'html'
}

function validateCommon(deps: AppDeps, op: Operation, req: FastifyRequest) {
  const params = { ...(req.params as Record<string, unknown>) }
  const query = { ...(req.query as Record<string, unknown>) }
  const errors = [...deps.contract.validateParams(op.operationId, 'path', params), ...deps.contract.validateParams(op.operationId, 'query', query)]
  const headers: Record<string, unknown> = {}
  for (const p of op.parameters.filter((p) => p.in === 'header')) {
    const value = header(req, p.name)
    if (value) headers[p.name] = value
    else if (p.required) errors.push({ field: p.name, message: msg('api.platform.povinna_hlavicka') })
  }
  errors.push(...deps.contract.validateParams(op.operationId, 'header', headers))
  return { params, query, errors }
}

function registerApi(app: FastifyInstance, deps: AppDeps, ops: Operation[], send: (reply: FastifyReply, r: HandlerResult) => FastifyReply) {
  const handlers = new Map(deps.modules.flatMap((m) => Object.entries(m.operations ?? {})))
  for (const op of ops) {
    const fn = handlers.get(op.operationId)!
    app.route({
      method: op.method.toUpperCase() as 'GET',
      url: op.routePath,
      config: { operationId: op.operationId } satisfies RouteConfig,
      handler: traced(async (req, reply) => {
        let identity
        try {
          identity = await deps.authenticate!(header(req, 'authorization'))
        } catch (e) {
          if (e instanceof TokenLifetimeRejected) deps.metrics?.tokenRejected.inc()
          throw e
        }
        const tenantId = await resolveTenant(deps.db, identity.issuer, identity.organization)
        // Vydavatel nebo organizace bez tenanta v registru: token je platný, ale do Marketingu nepatří.
        if (!tenantId) throw problems.unauthorized()
        const principal: Principal = {
          kind: identity.roles.includes('crm_integration') ? 'client' : 'user',
          id: identity.subject,
          roles: identity.roles,
          permissions: permissionsFor(deps.contract, identity.roles),
          displayName: identity.displayName,
          clientId: identity.clientId,
          verifiedEmail: identity.verifiedEmail,
        }
        try {
          authorize(deps.contract, op, principal.permissions)
        } catch (e) {
          // Odmítnutí 403 do auditu mimo transakci operace, bez těla požadavku (ADR-149).
          if (e instanceof ProblemError && e.status === 403) {
            await withTenant(deps.db, tenantId, (tx) =>
              writeAudit(tx, { actorType: principal.kind, actorId: principal.id, action: 'permission.denied', entityType: 'operation', entityId: op.operationId, outcome: 'denied', changedFields: e.missing, correlationId: String(req.id) }),
            ).catch((auditErr) => req.log.error({ err: auditErr }, 'zápis auditu odmítnutí selhal'))
          }
          throw e
        }
        const { params, query, errors } = validateCommon(deps, op, req)
        if (op.bodyTypes.length) {
          if (req.body === undefined || req.body === null) {
            if (op.bodyRequired) errors.push({ field: '(tělo)', message: msg('api.platform.povinne_telo') })
          } else errors.push(...deps.contract.validateBody(op.operationId, 'application/json', req.body))
        }
        if (errors.length) throw problems.validation(errors)
        const locale = deps.localization.negotiate(header(req, 'accept-language'))
        let result: HandlerResult
        try {
          result = await withTenant(deps.db, tenantId, (tx) => {
            const ctx: ApiContext = { op, tx, tenantId, principal, params, query, body: req.body, ifMatch: parseIfMatch(header(req, 'if-match')), correlationId: String(req.id), locale }
            return fn(ctx)
          })
        } catch (e) {
          // Odmítnutí 403 z obsluhy (pravidlo nad daty) do auditu mimo zrušenou transakci operace (ADR-149).
          if (e instanceof ProblemError && e.status === 403) {
            await withTenant(deps.db, tenantId, (tx) =>
              writeAudit(tx, { actorType: principal.kind, actorId: principal.id, action: 'permission.denied', entityType: e.auditEntity?.type ?? 'operation', entityId: e.auditEntity?.id ?? op.operationId, outcome: 'denied', changedFields: e.auditEntity ? [op.operationId] : e.missing, correlationId: String(req.id) }),
            ).catch((auditErr) => req.log.error({ err: auditErr }, 'zápis auditu odmítnutí selhal'))
          }
          throw e
        }
        return send(reply, result)
      }),
    })
  }
}

async function registerPublic(app: FastifyInstance, deps: AppDeps, ops: Operation[], send: (reply: FastifyReply, r: HandlerResult) => FastifyReply) {
  const handlers = new Map(deps.modules.flatMap((m) => Object.entries(m.publicOperations ?? {})))
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => done(null, parseUrlEncoded(body as string)))
  app.addContentTypeParser('multipart/form-data', { parseAs: 'buffer', bodyLimit: 16 * 1024 }, (req, body, done) => {
    const parsed = parseMultipart(body as Buffer, header(req, 'content-type') ?? '')
    if (!parsed) done(Object.assign(new Error('neplatné tělo'), { statusCode: 400 }), undefined)
    else done(null, parsed)
  })
  for (const op of ops) {
    const fn = handlers.get(op.operationId)!
    app.route({
      method: op.method.toUpperCase() as 'GET',
      url: op.routePath,
      config: { operationId: op.operationId } satisfies RouteConfig,
      handler: traced(async (req, reply) => {
        const { params, query, errors } = validateCommon(deps, op, req)
        const contentType = (header(req, 'content-type') ?? '').split(';')[0]!.trim().toLowerCase() || null
        let body: Record<string, unknown> | null = null
        if (op.bodyTypes.length) {
          if (!contentType || !op.bodyTypes.includes(contentType)) throw new ProblemError(415, 'unsupported-media-type')
          body = (req.body ?? null) as Record<string, unknown> | null
          if (body === null || typeof body !== 'object' || Array.isArray(body)) errors.push({ field: '(tělo)', message: msg('api.platform.povinne_telo') })
          else errors.push(...deps.contract.validateBody(op.operationId, contentType, body))
        }
        if (errors.length) throw problems.validation(errors)
        const ctx: PublicContext = { op, params, query, body, contentType, headers: lowerHeaders(req), ip: req.ip, correlationId: String(req.id), acceptLanguage: header(req, 'accept-language') }
        return send(reply, await fn(ctx))
      }),
    })
  }
}

async function registerInbound(app: FastifyInstance, deps: AppDeps, ops: Operation[]) {
  const verifiers = new Map(deps.modules.flatMap((m) => Object.entries(m.inboundVerifiers ?? {})))
  // Surové bajty těla pro ověření podpisu. JSON se čte až po ověření (ADR-25, ADR-141).
  await app.register(async (scope) => {
    scope.removeContentTypeParser(['application/json', 'text/plain'])
    scope.addContentTypeParser(['application/json', 'text/plain'], { parseAs: 'buffer', bodyLimit: 256 * 1024 }, (_req, body, done) => done(null, body))
    for (const op of ops) {
      const verify = verifiers.get(op.inboundSource!)!
      scope.route({
        method: 'POST',
        url: op.routePath,
        config: { operationId: op.operationId } satisfies RouteConfig,
        handler: traced(async (req, reply) => {
          const source = op.inboundSource!
          const reject = (problem: ProblemError, reason: string) => {
            deps.metrics?.inbound.inc({ source, outcome: 'rejected', reason })
            req.log.warn({ operation: op.operationId, reason }, 'příchozí požadavek odmítnut')
            throw problem
          }
          const { params, errors } = validateCommon(deps, op, req)
          if (errors.length) return reject(problems.notFound(), 'unknown_tenant')
          const tenantId = params.tenant_id as string
          const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
          let verdict
          try {
            verdict = await verify({ tenantId, rawBody, headers: lowerHeaders(req), now: new Date() })
          } catch {
            verdict = { ok: false as const, reason: 'bad_signature' as const }
          }
          if (!verdict.ok) {
            if (verdict.reason === 'unknown_tenant' || verdict.reason === 'source_disabled') return reject(problems.notFound(), verdict.reason)
            if (verdict.reason === 'invalid_body') return reject(problems.validation([{ field: '(tělo)', message: msg('api.platform.neplatny_format_pozadavku') }]), verdict.reason)
            return reject(new ProblemError(401, 'unauthorized', msg('api.inbound.neoverena_zadost')), verdict.reason)
          }
          // Tvar těla podle kontraktu až po ověření podpisu.
          if (source === 'crm') {
            let parsed: unknown
            try {
              parsed = JSON.parse(rawBody.toString('utf8'))
            } catch {
              return reject(problems.validation([{ field: '(tělo)', message: msg('api.platform.neplatny_format_pozadavku') }]), 'invalid_body')
            }
            const bodyErrors = deps.contract.validateBody(op.operationId, 'application/json', parsed)
            if (bodyErrors.length) return reject(problems.validation(bodyErrors), 'invalid_body')
          }
          let duplicate = verdict.events.length > 0
          await withTenant(deps.db, tenantId, async (tx) => {
            for (const e of verdict.events) {
              const r = await storeInbox(tx, source, e.senderEventId, e.type, e.payload)
              if (!r.duplicate) duplicate = false
            }
          })
          deps.metrics?.inbound.inc({ source, outcome: duplicate ? 'duplicate' : 'accepted', reason: 'none' })
          return reply.status(202).type('application/json').send({ accepted: true, duplicate })
        }),
      })
    }
  })
}
