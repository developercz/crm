import { Ajv2020 } from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import type { ModuleDefinition, RequestContext } from '../../platform/modules.js'
import type { MarketingConfig } from '../../platform/config.js'
import { OutboundDeferred, type OutboundGateway } from '../../platform/outbound.js'
import { msg, ProblemError, problems } from '../../platform/problem.js'
import { contactState } from '../core/index.js'
import { leadInfo } from '../leads/index.js'

// Konektor marketing (ADR-237). Stav souhlasů vlastní aplikace Marketing (ADR-224), CRM si ho nekopíruje a čte ho při každém
// dotazu na detail kontaktu nebo leadu přes bránu odchozích volání s tokenem důvěrného klienta crm v realmu marketing
// (ADR-223). Kill switch modulu konektor vypne a detail záznamu ukáže nedostupný stav, nic jiného se nezmění.
// Odpověď Marketingu se ověří schématem spotřebitele (docs/integrace/marketing-souhlas.md), neplatná je nedostupnost,
// aby se v CRM nikdy neukázal stav, kterému CRM nerozumí.

export type MarketingDeps = { config: MarketingConfig; outbound: OutboundGateway | null; now?: () => number }

type ConsentStatus = 'none' | 'pending' | 'granted' | 'withdrawn' | 'objected'
type UpstreamConsents = {
  suppressed: boolean
  consents: { purpose: string; purpose_type: 'marketing' | 'tracking'; label: string; label_translations?: Record<string, string>; status: ConsentStatus; changed_at: string | null }[]
}

// Schéma odpovědi GET /v1/subscribers/by-crm-ref/{type}/{id}/consents, které CRM od Marketingu očekává. Další vlastnosti
// odpověď smí nést (aditivní změna kontraktu Marketingu), CRM je nepoužije.
export const UPSTREAM_CONSENTS_SCHEMA = {
  type: 'object',
  required: ['suppressed', 'consents'],
  properties: {
    suppressed: { type: 'boolean' },
    consents: {
      type: 'array',
      maxItems: 50,
      items: {
        type: 'object',
        required: ['purpose', 'purpose_type', 'label', 'status', 'changed_at'],
        properties: {
          purpose: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,39}$' },
          purpose_type: { enum: ['marketing', 'tracking'] },
          label: { type: 'string', minLength: 1, maxLength: 200 },
          label_translations: { type: 'object', additionalProperties: { type: 'string', maxLength: 200 } },
          status: { enum: ['none', 'pending', 'granted', 'withdrawn', 'objected'] },
          changed_at: { type: ['string', 'null'], format: 'date-time' },
        },
      },
    },
  },
} as const

const ajv = new Ajv2020({ strict: false, allErrors: false })
addFormats.default(ajv)
const validUpstream = ajv.compile<UpstreamConsents>(UPSTREAM_CONSENTS_SCHEMA)

const unavailable = (key: string) => new ProblemError(503, 'connector-unavailable', msg(`api.marketing.${key}`))
const RESERVE_MS = 30_000

export function createMarketingModule(deps: MarketingDeps): ModuleDefinition {
  const now = deps.now ?? Date.now
  let token: { value: string; until: number } | null = null

  // Token klienta crm v realmu marketing přes bránu odchozích volání. Drží se do vypršení s rezervou, chyba nenese tělo odpovědi.
  async function accessToken(signal: AbortSignal): Promise<string> {
    if (token && now() < token.until) return token.value
    const config = deps.config
    if (!config.enabled || !deps.outbound) throw unavailable('konektor_neni_nastaven')
    const res = await deps.outbound.fetch({
      system: 'marketing',
      scope: 'token',
      pool: 'realtime',
      signal,
      timeoutMs: config.timeoutMs,
      url: config.tokenUrl,
      init: { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'client_credentials', client_id: config.clientId, client_secret: config.clientSecret }).toString() },
    })
    if (res.status !== 200) {
      await res.body?.cancel()
      throw unavailable('marketing_nedostupny')
    }
    const body = (await res.json().catch(() => null)) as { access_token?: unknown; expires_in?: unknown } | null
    if (typeof body?.access_token !== 'string' || typeof body.expires_in !== 'number') throw unavailable('marketing_nedostupny')
    token = { value: body.access_token, until: now() + Math.max(0, body.expires_in * 1000 - RESERVE_MS) }
    return token.value
  }

  async function consents(ctx: RequestContext, type: 'contact' | 'lead', id: string) {
    const config = deps.config
    if (!config.enabled || !deps.outbound) throw unavailable('konektor_neni_nastaven')
    const signal = AbortSignal.timeout(config.timeoutMs * 2)
    const read = async () =>
      deps.outbound!.fetch({
        system: 'marketing',
        scope: 'consents',
        pool: 'realtime',
        signal,
        timeoutMs: config.timeoutMs,
        url: new URL(`v1/subscribers/by-crm-ref/${type}/${encodeURIComponent(id)}/consents`, config.apiUrl),
        init: { headers: { accept: 'application/json', authorization: `Bearer ${await accessToken(signal)}` } },
      })
    let res: Response
    try {
      res = await read()
      // Token mohl Marketing zneplatnit dřív, než vypršel. Jeden nový pokus s novým tokenem.
      if (res.status === 401) {
        await res.body?.cancel()
        token = null
        res = await read()
      }
    } catch (e) {
      if (e instanceof ProblemError) throw e
      if (e instanceof OutboundDeferred) throw problems.upstreamThrottled(1)
      throw unavailable('marketing_nedostupny')
    }
    const fetchedAt = new Date(now()).toISOString()
    if (res.status === 404) {
      await res.body?.cancel()
      return { found: false, suppressed: false, consents: [], fetched_at: fetchedAt }
    }
    if (res.status !== 200) {
      await res.body?.cancel()
      throw unavailable('marketing_nedostupny')
    }
    const body = await res.json().catch(() => null)
    if (!validUpstream(body)) throw unavailable('neplatna_odpoved')
    return {
      found: true,
      suppressed: body.suppressed,
      consents: body.consents.map((c) => ({ purpose: c.purpose, purpose_type: c.purpose_type, label: c.label, label_translations: c.label_translations ?? {}, status: c.status, changed_at: c.changed_at })),
      fetched_at: fetchedAt,
    }
  }

  return {
    id: 'marketing',
    category: 'connector',
    dependsOn: ['platform', 'core', 'leads'],
    migrations: null,
    personalData: false,
    erasurePhase: null,
    operations: {
      // Kontakt v rozsahu dat uživatele, jinak 404 dřív, než se zavolá Marketing.
      async getContactMarketingConsents(ctx) {
        const c = await contactState(ctx.db, ctx.params.id)
        const owners = await ctx.visibleOwners()
        if (!c.exists || (owners !== null && c.ownerId !== null && !owners.includes(c.ownerId))) throw problems.notFound()
        return { status: 200, headers: { 'Cache-Control': 'no-store' }, body: await consents(ctx, 'contact', ctx.params.id) }
      },
      // Lead bez vlastníka vidí každý s crm:leads:read (ADR-104).
      async getLeadMarketingConsents(ctx) {
        const l = await leadInfo(ctx.db, ctx.params.id)
        const owners = await ctx.visibleOwners()
        if (!l || (owners !== null && l.ownerId !== null && !owners.includes(l.ownerId))) throw problems.notFound()
        return { status: 200, headers: { 'Cache-Control': 'no-store' }, body: await consents(ctx, 'lead', ctx.params.id) }
      },
    },
  }
}
