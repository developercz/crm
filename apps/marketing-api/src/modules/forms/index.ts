import { randomBytes } from 'node:crypto'
import { writeAudit } from '../../platform/audit.js'
import { normalizeEmail, powValid, type TenantKeys } from '../../platform/crypto.js'
import { withTenant, type Db, type TenantTx } from '../../platform/db.js'
import { escapeHtml, page, pageHeaders } from '../../platform/html.js'
import { etag, requireVersion } from '../../platform/http.js'
import type { Localization } from '../../platform/i18n.js'
import type { Metrics } from '../../platform/metrics.js'
import type { HandlerResult, ModuleDefinition, PublicContext } from '../../platform/modules.js'
import type { PolicyReader } from '../../platform/policies.js'
import { msg, problems, ProblemError, type FieldError } from '../../platform/problem.js'
import type { QuotaBackend } from '../../platform/quota.js'
import type { AudiencePort } from '../audience/index.js'
import type { ConsentPort } from '../consent/index.js'
import { labelOf } from '../consent/purposes.js'
import type { DeliveryPort } from '../delivery/index.js'
import type { SettingsPort } from '../settings/index.js'
import type { TenantsPort } from '../tenants/index.js'
import { EMBED_SCRIPT, formHtml, type FormView } from './embed.js'

// Formuláře přihlášení k odběru pro cizí weby (ADR-231): CORS jen pro povolené původy bez credentials, kontrola Origin
// nebo Referer u formuláře bez JavaScriptu, ochrana proti botům bez služeb třetích stran a stejná odpověď pro novou
// i existující adresu.

type FormRow = { id: string; name: string; status: string; locale: string; purpose_ids: string[]; fields: string[]; allowed_origins: string[]; allow_without_script: boolean; created_at: Date; updated_at: Date; version: number }

export type FormsDeps = {
  db: Db
  keys: TenantKeys
  policies: PolicyReader
  localization: Localization
  quota: QuotaBackend
  metrics: Metrics | null
  publicBaseUrl: string
  audience: AudiencePort
  consent: ConsentPort
  delivery: DeliveryPort
  settings: SettingsPort
  tenants: TenantsPort
}

const COLUMNS = ['id', 'name', 'status', 'locale', 'purpose_ids', 'fields', 'allowed_origins', 'allow_without_script', 'created_at', 'updated_at', 'version'] as const

const dayIn = (timeZone: string, now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)

// Port formulářů pro spouštěč řady po potvrzeném odeslání formuláře (ADR-302). Jen existence aktivního formuláře.
export type FormsPort = { isActive(tx: TenantTx, id: string): Promise<boolean> }
export const formsPort: FormsPort = {
  async isActive(tx, id) {
    return !!(await tx.selectFrom('forms.forms').select('id').where('id', '=', id).where('status', '=', 'active').executeTakeFirst())
  },
}

export function formsModule(deps: FormsDeps): ModuleDefinition {
  const publicOrigin = new URL(deps.publicBaseUrl).origin

  const effectiveOrigins = async (tx: TenantTx, form: FormRow) => {
    const active = new Set(await deps.settings.activeOrigins(tx))
    return form.allowed_origins.filter((o) => active.has(o))
  }

  const formBody = async (tx: TenantTx, f: FormRow) => ({
    id: f.id,
    name: f.name,
    status: f.status,
    locale: f.locale,
    purpose_ids: f.purpose_ids,
    fields: f.fields,
    allowed_origins: await effectiveOrigins(tx, f),
    allow_without_script: f.allow_without_script,
    form_key: deps.keys.formKey(tx.tenantId, f.id),
    created_at: f.created_at.toISOString(),
    updated_at: f.updated_at.toISOString(),
    version: f.version,
  })

  const loadForm = async (tx: TenantTx, id: string) => (await tx.selectFrom('forms.forms').select([...COLUMNS]).where('id', '=', id).executeTakeFirst()) ?? null

  // Účely formuláře musí být aktivní a aspoň jeden pro obchodní sdělení. Původy jen z povolených původů tenanta.
  const checkConfig = async (tx: TenantTx, purposeIds: string[] | undefined, origins: string[] | undefined) => {
    const errors: FieldError[] = []
    if (purposeIds) {
      const purposes = await deps.consent.activePurposes(tx, purposeIds)
      if (purposes.length !== purposeIds.length) errors.push({ field: 'purpose_ids', message: msg('api.forms.neznamy_ucel') })
      else if (!purposes.some((p) => p.type === 'marketing')) errors.push({ field: 'purpose_ids', message: msg('api.forms.chybi_ucel_obchodniho_sdeleni') })
    }
    if (origins) {
      const active = new Set(await deps.settings.activeOrigins(tx))
      const unknown = origins.filter((o) => !active.has(o))
      if (unknown.length) errors.push({ field: 'allowed_origins', message: msg('api.forms.puvod_neni_v_nastaveni', { origins: unknown }) })
    }
    if (errors.length) throw problems.validation(errors)
  }

  const viewOf = async (tx: TenantTx, form: FormRow, locale: string): Promise<FormView> => {
    const t = await deps.tenants.info(tx)
    const purposes = await deps.consent.activePurposes(tx, form.purpose_ids)
    return {
      key: deps.keys.formKey(tx.tenantId, form.id),
      fields: form.fields,
      purposes: form.purpose_ids.flatMap((id) => {
        const p = purposes.find((x) => x.id === id)
        if (!p) return []
        const text = labelOf(p, locale, t.defaultLocale)
        return [{ key: p.key, label: text.label, description: text.description, type: p.type }]
      }),
    }
  }

  const corsHeaders = (origin: string, methods: string) => ({ 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': methods, 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '600', Vary: 'Origin' })

  // Původ požadavku z Origin, jinak z Referer. Hostovaná stránka na veřejném hostu je povolená vždy.
  const requestOrigin = (ctx: PublicContext): string | null => {
    const origin = ctx.headers.origin
    if (origin && origin !== 'null') return origin
    const referer = ctx.headers.referer
    if (!referer) return null
    try {
      return new URL(referer).origin
    } catch {
      return null
    }
  }

  // Formulář z podepsaného klíče a jeho povolené původy. Neplatný klíč i archivovaný formulář jsou 404.
  const resolve = async (ctx: PublicContext) => {
    const parsed = deps.keys.parseFormKey(String(ctx.params.form_key))
    if (!parsed) throw problems.notFound()
    return parsed
  }

  const withCors = (e: unknown, cors: Record<string, string> | null): never => {
    if (e instanceof ProblemError && cors) throw new ProblemError(e.status, e.slug, e.detail, e.errors, e.missing, { ...e.headers, ...cors })
    throw e
  }

  const quota = async (tx: TenantTx, ctx: PublicContext, tenantId: string, formId: string) => {
    const perForm = await deps.policies.get<number>(tx, 'form_quota_per_minute')
    const perIp = await deps.policies.get<number>(tx, 'form_quota_per_ip_per_minute')
    for (const [key, limit] of [[`form:${tenantId}:${formId}`, perForm], [`formip:${tenantId}:${deps.keys.ipKey(tenantId, ctx.ip)}`, perIp]] as const) {
      const d = await deps.quota.take(key, limit, limit)
      if (!d.allowed) {
        deps.metrics?.formSubmissions.inc({ outcome: 'rate_limited' })
        throw problems.rateLimited(d.retryAfterSeconds)
      }
    }
  }

  const preflight = (methods: string) => async (ctx: PublicContext): Promise<HandlerResult> => {
    const { tenantId, formId } = await resolve(ctx)
    const origin = ctx.headers.origin
    return withTenant(deps.db, tenantId, async (tx) => {
      const form = await loadForm(tx, formId)
      if (!form || form.status !== 'active') throw problems.notFound()
      if (!origin || !(await effectiveOrigins(tx, form)).includes(origin)) throw problems.originNotAllowed()
      return { status: 204, headers: corsHeaders(origin, methods) }
    })
  }

  return {
    id: 'forms',
    category: 'domain',
    dependsOn: ['tenants', 'settings', 'audience', 'consent', 'delivery'],
    schema: 'forms',
    operations: {
      async listForms(ctx) {
        const rows = await ctx.tx.selectFrom('forms.forms').select([...COLUMNS]).orderBy('created_at', 'desc').execute()
        const items = []
        for (const r of rows) items.push(await formBody(ctx.tx, r))
        return { status: 200, body: { items } }
      },
      async createForm(ctx) {
        const b = ctx.body as { name: string; locale: string; purpose_ids: string[]; fields?: string[]; allowed_origins?: string[]; allow_without_script?: boolean }
        await checkConfig(ctx.tx, b.purpose_ids, b.allowed_origins ?? [])
        const row = await ctx.tx
          .insertInto('forms.forms')
          .values({ tenant_id: ctx.tenantId, name: b.name, locale: b.locale, purpose_ids: b.purpose_ids, fields: b.fields ?? [], allowed_origins: b.allowed_origins ?? [], allow_without_script: b.allow_without_script ?? true, created_by: ctx.principal.id })
          .returning([...COLUMNS])
          .executeTakeFirstOrThrow()
        await writeAudit(ctx.tx, { actorType: 'user', actorId: ctx.principal.id, action: 'forms.created', entityType: 'form', entityId: row.id, correlationId: ctx.correlationId })
        return { status: 201, body: await formBody(ctx.tx, row), headers: { ETag: etag(row.version) } }
      },
      async getForm(ctx) {
        const f = await loadForm(ctx.tx, String(ctx.params.id))
        if (!f) throw problems.notFound()
        return { status: 200, body: await formBody(ctx.tx, f), headers: { ETag: etag(f.version) } }
      },
      async updateForm(ctx) {
        const f = await loadForm(ctx.tx, String(ctx.params.id))
        if (!f) throw problems.notFound()
        requireVersion(ctx.ifMatch, f.version)
        const b = ctx.body as Partial<{ name: string; locale: string; purpose_ids: string[]; fields: string[]; allowed_origins: string[]; allow_without_script: boolean; status: string }>
        await checkConfig(ctx.tx, b.purpose_ids, b.allowed_origins)
        const row = await ctx.tx
          .updateTable('forms.forms')
          .set((eb) => ({ ...b, updated_at: new Date(), version: eb('version', '+', 1) }))
          .where('id', '=', f.id)
          .returning([...COLUMNS])
          .executeTakeFirstOrThrow()
        await writeAudit(ctx.tx, { actorType: 'user', actorId: ctx.principal.id, action: 'forms.updated', entityType: 'form', entityId: f.id, changedFields: Object.keys(b), correlationId: ctx.correlationId })
        return { status: 200, body: await formBody(ctx.tx, row), headers: { ETag: etag(row.version) } }
      },
      async getFormEmbed(ctx) {
        const f = await loadForm(ctx.tx, String(ctx.params.id))
        if (!f) throw problems.notFound()
        const view = await viewOf(ctx.tx, f, f.locale)
        const t = deps.localization.translator(deps.localization.negotiate(undefined, f.locale))
        const action = `${deps.publicBaseUrl}/v1/public/forms/${view.key}/submissions`
        return {
          status: 200,
          body: {
            form_key: view.key,
            hosted_url: `${deps.publicBaseUrl}/v1/public/forms/${view.key}`,
            html: formHtml({ action, view, t }),
            script: `<script src="${deps.publicBaseUrl}/v1/public/embed.js" async></script>`,
          },
        }
      },
    },
    publicOperations: {
      async getEmbedScript() {
        return { status: 200, type: 'text/javascript; charset=utf-8', headers: { 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'cross-origin' }, body: EMBED_SCRIPT }
      },
      async getHostedForm(ctx) {
        const { tenantId, formId } = await resolve(ctx)
        return withTenant(deps.db, tenantId, async (tx) => {
          const form = await loadForm(tx, formId)
          if (!form || form.status !== 'active') throw problems.notFound()
          const locale = deps.localization.negotiate(ctx.acceptLanguage, form.locale)
          const t = deps.localization.translator(locale)
          const difficulty = await deps.policies.get<number>(tx, 'form_pow_difficulty')
          const token = deps.keys.sign(tenantId, { k: 'form', f: formId, t: Date.now(), d: difficulty, n: randomBytes(8).toString('hex') })
          const view = await viewOf(tx, form, locale)
          return {
            status: 200,
            type: 'text/html; charset=utf-8',
            headers: { ...pageHeaders(), 'Content-Language': locale },
            body: page({ lang: locale, title: t(msg('public.form.title')), body: formHtml({ action: `/v1/public/forms/${view.key}/submissions`, view, t, token }), script: '/v1/public/embed.js' }),
          }
        })
      },
      async getFormChallenge(ctx) {
        const { tenantId, formId } = await resolve(ctx)
        const origin = ctx.headers.origin
        let cors: Record<string, string> | null = null
        try {
          return await withTenant(deps.db, tenantId, async (tx) => {
            const form = await loadForm(tx, formId)
            if (!form || form.status !== 'active') throw problems.notFound()
            if (origin && origin !== publicOrigin) {
              if (!(await effectiveOrigins(tx, form)).includes(origin)) throw problems.originNotAllowed()
              cors = corsHeaders(origin, 'GET, OPTIONS')
            }
            const perIp = await deps.policies.get<number>(tx, 'form_quota_per_ip_per_minute')
            const d = await deps.quota.take(`formch:${tenantId}:${deps.keys.ipKey(tenantId, ctx.ip)}`, perIp * 3, perIp * 3)
            if (!d.allowed) throw problems.rateLimited(d.retryAfterSeconds)
            const difficulty = await deps.policies.get<number>(tx, 'form_pow_difficulty')
            const minFill = await deps.policies.get<number>(tx, 'form_min_fill_seconds')
            const token = deps.keys.sign(tenantId, { k: 'form', f: formId, t: Date.now(), d: difficulty, n: randomBytes(8).toString('hex') })
            return { status: 200, body: { token, pow_difficulty: difficulty, min_fill_seconds: minFill }, headers: { ...(cors ?? {}), 'Cache-Control': 'no-store' } }
          })
        } catch (e) {
          return withCors(e, cors)
        }
      },
      preflightFormChallenge: preflight('GET, OPTIONS'),
      preflightFormSubmission: preflight('POST, OPTIONS'),
      async submitForm(ctx) {
        const { tenantId, formId } = await resolve(ctx)
        const json = ctx.contentType === 'application/json'
        const origin = requestOrigin(ctx)
        let cors: Record<string, string> | null = null
        const body = ctx.body as { email: string; first_name?: string; last_name?: string; purposes?: string | string[]; website?: string; token?: string; pow?: string; locale?: string }
        try {
          return await withTenant(deps.db, tenantId, async (tx) => {
            const form = await loadForm(tx, formId)
            if (!form || form.status !== 'active') throw problems.notFound()
            const allowedOrigins = await effectiveOrigins(tx, form)
            if (!origin || (origin !== publicOrigin && !allowedOrigins.includes(origin))) {
              deps.metrics?.formSubmissions.inc({ outcome: 'origin_rejected' })
              throw problems.originNotAllowed()
            }
            if (ctx.headers.origin && ctx.headers.origin !== publicOrigin) cors = corsHeaders(ctx.headers.origin, 'POST, OPTIONS')
            await quota(tx, ctx, tenantId, formId)
            const locale = deps.localization.negotiate(undefined, body.locale ?? form.locale)
            const t = deps.localization.translator(locale)
            const accepted = (): HandlerResult =>
              json
                ? { status: 202, body: { status: 'check_email' }, headers: { ...(cors ?? {}), 'Cache-Control': 'no-store' } }
                : { status: 200, type: 'text/html; charset=utf-8', headers: { ...pageHeaders(), 'Content-Language': locale }, body: page({ lang: locale, title: t(msg('public.form.thanks_title')), body: `<p class="status" role="status">${escapeHtml(t(msg('public.form.check_email')))}</p>` }) }
            // Skryté pole vyplní jen bot. Odpověď je stejná jako úspěch, aby se z ní bot nic nedozvěděl.
            if (body.website) {
              deps.metrics?.formSubmissions.inc({ outcome: 'honeypot' })
              return accepted()
            }
            const tokenErrors: FieldError[] = []
            if (body.token) {
              const v = deps.keys.verify(body.token, 'form')
              const ttl = await deps.policies.get<number>(tx, 'form_token_ttl_seconds')
              const age = v ? (Date.now() - Number(v.payload.t)) / 1000 : Infinity
              if (!v || v.tenantId !== tenantId || v.payload.f !== formId || age > ttl || age < -60) tokenErrors.push({ field: 'token', message: msg('api.forms.formular_vyprsel') })
              else {
                if (age < (await deps.policies.get<number>(tx, 'form_min_fill_seconds'))) {
                  deps.metrics?.formSubmissions.inc({ outcome: 'too_fast' })
                  return accepted()
                }
                if (body.pow) {
                  if (!powValid(body.token, body.pow, Number(v.payload.d))) tokenErrors.push({ field: 'pow', message: msg('api.forms.vyzva_neplatna') })
                } else if (json || !form.allow_without_script) tokenErrors.push({ field: 'pow', message: msg('api.forms.vyzva_chybi') })
              }
            } else if (json || !form.allow_without_script) tokenErrors.push({ field: 'token', message: msg('api.forms.vyzva_chybi') })
            if (tokenErrors.length) {
              deps.metrics?.formSubmissions.inc({ outcome: 'challenge_failed' })
              throw problems.validation(tokenErrors)
            }
            const email = normalizeEmail(body.email)
            const chosen = [...new Set([body.purposes ?? []].flat())]
            const purposes = (await deps.consent.activePurposes(tx, form.purpose_ids)).filter((p) => chosen.includes(p.key))
            const errors: FieldError[] = []
            if (!email) errors.push({ field: 'email', message: msg('api.forms.neplatna_adresa') })
            if (chosen.some((k) => !purposes.some((p) => p.key === k))) errors.push({ field: 'purposes', message: msg('api.forms.neznamy_ucel') })
            else if (!purposes.some((p) => p.type === 'marketing')) errors.push({ field: 'purposes', message: msg('api.forms.vyberte_ucel') })
            if (errors.length) {
              deps.metrics?.formSubmissions.inc({ outcome: 'invalid' })
              throw problems.validation(errors)
            }
            const hash = deps.keys.emailHash(tenantId, email!)
            // Potlačená adresa nedostane nic a odběratel se znovu nezaloží, odpověď je přesto stejná (ADR-231 bod 4).
            if (await deps.delivery.isSuppressed(tx, hash)) {
              deps.metrics?.formSubmissions.inc({ outcome: 'suppressed' })
              return accepted()
            }
            const { subscriber } = await deps.audience.createOrGet(tx, { email: email!, hash, locale, source: 'form', firstName: form.fields.includes('first_name') ? body.first_name?.trim() || null : null, lastName: form.fields.includes('last_name') ? body.last_name?.trim() || null : null })
            if (subscriber.status !== 'active' || (await deps.audience.lockedIds(tx, [subscriber.id])).size) {
              deps.metrics?.formSubmissions.inc({ outcome: 'locked' })
              return accepted()
            }
            const doi = await deps.consent.request(tx, { subscriber, purposes, formId, locale })
            if (doi) {
              const limit = await deps.policies.get<number>(tx, 'double_opt_in_max_per_address_per_day')
              const tenant = await deps.tenants.info(tx)
              if (await deps.delivery.takeDoiQuota(tx, hash, limit, dayIn(tenant.timeZone))) {
                await deps.delivery.enqueueDoi(tx, { messageId: doi.messageId, subscriberId: subscriber.id, doiRequestId: doi.doiRequestId, locale, expiresAt: doi.expiresAt, correlationId: ctx.correlationId })
                deps.metrics?.formSubmissions.inc({ outcome: 'accepted' })
              } else deps.metrics?.formSubmissions.inc({ outcome: 'doi_limit' })
            } else deps.metrics?.formSubmissions.inc({ outcome: 'already_granted' })
            return accepted()
          })
        } catch (e) {
          return withCors(e, cors)
        }
      },
    },
  }
}
