import { createHash, randomUUID } from 'node:crypto'
import type { Selectable } from 'kysely'
import { refById, type ModuleDefinition, type ReplayRef, type RequestContext } from '../../platform/modules.js'
import type { Database, Db, Tx } from '../../platform/db.js'
import { icuParams, msg, problems, type Localization, type Translate } from '../../platform/problem.js'
import { etag, requireVersion } from '../../platform/http.js'
import { writeAudit } from '../../platform/audit.js'
import { readUserPreferences, userTimeZone, writeUserLocale, writeUserTimeZone } from '../../platform/users.js'
import { validTimeZone } from '../../platform/business-time.js'
import { checkMessage, type ShippedMessages } from '../../platform/messages.js'
import type { PolicyReader } from '../../platform/policies.js'
import { IntlMessageFormat } from 'intl-messageformat'

type Row = Selectable<Database['i18n.locales']>

// Vypnuté jazyky vidí jen správa jazyků a překladatelé (ADR-96).
const managesLocales = (ctx: RequestContext) => ctx.principal.permissions.has('crm:settings:admin') || ctx.principal.permissions.has('crm:i18n:translate')

// ---------- veřejné API pro ostatní moduly (ADR-35) ----------

// Registrované jazyky včetně vypnutých. Překlady konfigurovaných názvů lze připravit i pro vypnutý jazyk.
export async function registeredLocales(db: Db | Tx): Promise<string[]> {
  return (await db.selectFrom('i18n.locales').select('code').orderBy('code').execute()).map((r) => r.code)
}

export async function enabledLocales(db: Db | Tx): Promise<string[]> {
  return (await db.selectFrom('i18n.locales').select('code').where('enabled', '=', true).orderBy('code').execute()).map((r) => r.code)
}

// Zvolený jazyk uživatele a jazyk, ve kterém mu UI odpovídá. Vypnutý jazyk nahradí výchozí jazyk firmy.
export async function userLocale(db: Db | Tx, userId: string, defaultLocale: string): Promise<{ locale: string | null; effective: string; version: number }> {
  const p = await readUserPreferences(db, userId)
  const locale = p?.locale ?? null
  const enabled = locale ? (await enabledLocales(db)).includes(locale) : false
  return { locale, effective: enabled ? locale! : defaultLocale, version: p?.version ?? 1 }
}

// ---------- katalog textů (ADR-96, ADR-108) ----------

type LocaleRow = Pick<Row, 'code' | 'fallback' | 'messages'>

export class MessageCatalog {
  readonly sourceKeys: string[]

  constructor(private readonly shipped: ShippedMessages) {
    this.sourceKeys = Object.keys(shipped.bundles.get(shipped.source) ?? {}).sort()
  }

  // Vlastní texty jazyka: dodané nasazením a nad nimi překlady z API, jen klíče zdrojového jazyka.
  own(r: LocaleRow): Record<string, string> {
    const all = { ...(this.shipped.bundles.get(r.code) ?? {}), ...(r.messages as Record<string, string>) }
    return Object.fromEntries(this.sourceKeys.filter((k) => k in all).map((k) => [k, all[k]!]))
  }

  // Výsledné texty, jak je UI zobrazí: jazyk, jeho fallbacky, výchozí jazyk firmy a nakonec zdrojový jazyk.
  resolve(locales: Map<string, LocaleRow>, code: string, defaultLocale: string): Record<string, string> {
    const chain: string[] = []
    let next: string | null = code
    while (next !== null && !chain.includes(next)) {
      chain.push(next)
      next = locales.get(next)?.fallback ?? null
    }
    for (const c of [defaultLocale, this.shipped.source]) if (!chain.includes(c)) chain.push(c)
    const out: Record<string, string> = {}
    for (const c of chain.reverse()) {
      const r = locales.get(c)
      Object.assign(out, r ? this.own(r) : (this.shipped.bundles.get(c) ?? {}))
    }
    return Object.fromEntries(this.sourceKeys.map((k) => [k, out[k]!]))
  }
}

// Překlad chybových textů API (ADR-96, ADR-110). Výsledné texty jazyka se drží v cache nejvýš cacheSeconds,
// takže nový překlad se projeví stejně rychle jako v UI.
export function createLocalization(db: Db, shipped: ShippedMessages, policies: PolicyReader, cacheSeconds = 60): Localization {
  const catalog = new MessageCatalog(shipped)
  const cache = new Map<string, { at: number; translate: Translate }>()
  const fresh = (at: number) => Date.now() - at < cacheSeconds * 1000

  async function languages() {
    return new Map((await db.selectFrom('i18n.locales').select(['code', 'fallback', 'messages', 'enabled']).execute()).map((r) => [r.code, r]))
  }

  return {
    async locale(userId, acceptLanguage) {
      const defaultLocale = await policies.get<string>('default_locale')
      if (userId) return (await userLocale(db, userId, defaultLocale)).effective
      if (!acceptLanguage) return defaultLocale
      const enabled = await enabledLocales(db)
      return pickLanguage(acceptLanguage, enabled) ?? defaultLocale
    },
    async translator(locale) {
      const hit = cache.get(locale)
      if (hit && fresh(hit.at)) return hit.translate
      const texts = catalog.resolve(await languages(), locale, await policies.get<string>('default_locale'))
      const compiled = new Map<string, IntlMessageFormat>()
      const translate: Translate = (m) => {
        const text = texts[m.key]
        if (text === undefined) return m.key
        let f = compiled.get(m.key)
        if (!f) {
          f = new IntlMessageFormat(text, locale)
          compiled.set(m.key, f)
        }
        return String(f.format(icuParams(m.params, locale)))
      }
      cache.set(locale, { at: Date.now(), translate })
      return translate
    },
  }
}

// Nejvhodnější zapnutý jazyk z Accept-Language podle váhy q. Shoda celého kódu, jinak primárního jazyka.
export function pickLanguage(header: string, enabled: string[]): string | null {
  const wanted = header
    .split(',')
    .map((part, i) => {
      const [tag, ...rest] = part.trim().split(';')
      const q = Number(rest.find((r) => r.trim().startsWith('q='))?.trim().slice(2) ?? 1)
      return { tag: tag!.trim(), q: Number.isFinite(q) ? q : 0, i }
    })
    .filter((w) => w.tag && w.q > 0)
    .sort((a, b) => b.q - a.q || a.i - b.i)
  for (const w of wanted) {
    const exact = enabled.find((e) => e.toLowerCase() === w.tag.toLowerCase())
    if (exact) return exact
    const primary = w.tag.split('-')[0]!.toLowerCase()
    const partial = enabled.find((e) => e.split('-')[0]!.toLowerCase() === primary)
    if (partial) return partial
  }
  return null
}

// ---------- modul ----------

export function createI18nModule(shipped: ShippedMessages): ModuleDefinition {
  const catalog = new MessageCatalog(shipped)
  const { sourceKeys } = catalog
  const own = (r: Row) => catalog.own(r)

  const toLocale = (r: Row) => ({
    id: r.id,
    code: r.code,
    name: r.name,
    enabled: r.enabled,
    fallback: r.fallback,
    coverage: sourceKeys.length ? Math.round((Object.keys(own(r)).length / sourceKeys.length) * 10_000) / 10_000 : 1,
    messages_version: r.messages_version,
    version: r.version,
    changed_by: r.changed_by ?? null,
    changed_at: r.changed_at ? new Date(r.changed_at).toISOString() : null,
  })

  async function all(db: Db | Tx): Promise<Map<string, Row>> {
    return new Map((await db.selectFrom('i18n.locales').selectAll().execute()).map((r) => [r.code, r]))
  }

  async function load(ctx: RequestContext, code: string, forUpdate: boolean): Promise<Row> {
    let q = ctx.db.selectFrom('i18n.locales').selectAll().where('code', '=', code)
    if (forUpdate) q = q.forUpdate()
    const r = await q.executeTakeFirst()
    if (!r) throw problems.notFound()
    return r
  }

  // Řetězec fallbacku nesmí mít cyklus a musí vést jen přes registrované jazyky (ADR-96).
  function checkFallback(locales: Map<string, Row>, code: string, fallback: string | null, defaultLocale: string) {
    if (fallback === null) {
      if (code !== defaultLocale) throw problems.validation([{ field: 'fallback', message: msg('api.i18n.fallback_muze_chybet_jen') }])
      return
    }
    const seen = new Set([code])
    let next: string | null = fallback
    while (next !== null) {
      if (seen.has(next)) throw problems.validation([{ field: 'fallback', message: msg('api.i18n.retezec_fallbacku_ma_cyklus') }])
      const l = locales.get(next)
      if (!l) throw problems.validation([{ field: 'fallback', message: msg('api.i18n.jazyk_neni_registrovany') }])
      seen.add(next)
      next = l.fallback
    }
  }

  async function changed(ctx: RequestContext, r: Row, change: 'created' | 'updated' | 'messages_updated', fields: string[]) {
    const tx = ctx.db as Tx
    await ctx.events.write(tx, {
      type: 'settings.locale_changed',
      aggregateType: 'locale',
      aggregateId: r.id,
      aggregateVersion: r.version,
      actor: { type: 'user', id: ctx.principal.id },
      correlationId: ctx.correlationId,
      data: { locale_id: r.id, code: r.code, change, enabled: r.enabled, messages_version: r.messages_version },
    })
    await writeAudit(tx, { actorType: 'user', actorId: ctx.principal.id, action: `settings.locale_${change}`, entityType: 'locale', entityId: r.id, changedFields: fields, correlationId: ctx.correlationId })
  }

  return {
    id: 'i18n',
    category: 'platform',
    dependsOn: ['platform'],
    migrations: 'i18n',
    personalData: false,
    erasurePhase: null,
    // Klasifikace sloupců pro anonymizaci kopie databáze v sandboxu (ADR-213).
    anonymization: {
      personal: {},
      safe: [
        'i18n.locales.code',
        'i18n.locales.fallback',
        'i18n.locales.messages',
        'i18n.locales.name',
      ],
    },
    // Opakování založení jazyka (ADR-142). Kontrakt nemá čtení jednoho jazyka, založení i čtení je jen pro správce jazyků,
    // oprávnění ověřila platforma u zápisu. Vrací i vypnutý jazyk, jako ho vrátilo založení.
    replays: {
      createLocale: {
        ref: refById,
        read: async (ctx: RequestContext, ref: ReplayRef) => {
          const row = await ctx.db.selectFrom('i18n.locales').selectAll().where('id', '=', ref.resourceId!).executeTakeFirst()
          if (!row) throw problems.notFound()
          return { status: 200, body: toLocale(row), headers: { ETag: etag(row.version) } }
        },
      },
    },
    operations: {
      async listLocales(ctx) {
        let q = ctx.db.selectFrom('i18n.locales').selectAll()
        if (!(ctx.query.include_disabled && managesLocales(ctx))) q = q.where('enabled', '=', true)
        const rows = await q.orderBy('code').execute()
        return { status: 200, body: { items: rows.map(toLocale) } }
      },

      async createLocale(ctx) {
        const tx = ctx.db as Tx
        const b = ctx.body as { code: string; name: string; enabled?: boolean; fallback?: string }
        const locales = await all(tx)
        if (locales.has(b.code)) throw problems.conflict(msg('api.i18n.jazyk_uz_existuje_vypnuty'))
        const defaultLocale = await ctx.policies.get<string>('default_locale')
        const fallback = b.fallback ?? defaultLocale
        checkFallback(locales, b.code, fallback, defaultLocale)
        const row = await tx
          .insertInto('i18n.locales')
          .values({ id: randomUUID(), code: b.code, name: b.name, enabled: b.enabled ?? false, fallback, messages: '{}', messages_version: 0, version: 1, created_at: new Date(), updated_at: new Date(), changed_by: ctx.principal.id, changed_at: new Date() })
          .returningAll()
          .executeTakeFirstOrThrow()
        await changed(ctx, row, 'created', Object.keys(b))
        return { status: 201, body: toLocale(row), headers: { ETag: etag(row.version) } }
      },

      async updateLocale(ctx) {
        const tx = ctx.db as Tx
        const r = await load(ctx, ctx.params.code, true)
        requireVersion(ctx.ifMatch, r.version)
        const b = ctx.body as { name?: string; enabled?: boolean; fallback?: string | null }
        const defaultLocale = await ctx.policies.get<string>('default_locale')
        if (b.enabled === false && r.code === defaultLocale) throw problems.conflict(msg('api.i18n.vychozi_jazyk_firmy_nelze'))
        if ('fallback' in b) checkFallback(await all(tx), r.code, b.fallback ?? null, defaultLocale)
        const fields = Object.keys(b).filter((k) => (b as Record<string, unknown>)[k] !== (r as Record<string, unknown>)[k])
        if (!fields.length) return { status: 200, body: toLocale(r), headers: { ETag: etag(r.version) } }
        const row = await tx
          .updateTable('i18n.locales')
          .set({ ...(b.name !== undefined ? { name: b.name } : {}), ...(b.enabled !== undefined ? { enabled: b.enabled } : {}), ...('fallback' in b ? { fallback: b.fallback ?? null } : {}), version: r.version + 1, updated_at: new Date(), changed_by: ctx.principal.id, changed_at: new Date() })
          .where('id', '=', r.id)
          .returningAll()
          .executeTakeFirstOrThrow()
        await changed(ctx, row, 'updated', fields)
        return { status: 200, body: toLocale(row), headers: { ETag: etag(row.version) } }
      },

      async getMessageBundle(ctx) {
        const locales = await all(ctx.db)
        const r = locales.get(ctx.params.code)
        if (!r || (!r.enabled && !managesLocales(ctx))) throw problems.notFound()
        if (ctx.query.resolved !== false) {
          const messages = catalog.resolve(locales, r.code, await ctx.policies.get<string>('default_locale'))
          // Výsledek závisí i na fallback jazycích, proto je ETag otisk obsahu (ADR-108).
          const hash = createHash('sha256').update(JSON.stringify(messages)).digest('base64url').slice(0, 22)
          return { status: 200, body: { locale: r.code, messages, missing_keys: [], version: r.messages_version }, headers: { ETag: `"${hash}"` } }
        }
        const messages = own(r)
        return { status: 200, body: { locale: r.code, messages, missing_keys: sourceKeys.filter((k) => !(k in messages)), version: r.messages_version }, headers: { ETag: etag(r.messages_version) } }
      },

      // Texty výchozího a zdrojového jazyka dodává nasazení, přes API se překládají jen ostatní jazyky (ADR-96).
      async replaceMessageBundle(ctx) {
        const tx = ctx.db as Tx
        const r = await load(ctx, ctx.params.code, true)
        requireVersion(ctx.ifMatch, r.messages_version)
        if (r.code === (await ctx.policies.get<string>('default_locale')) || r.code === shipped.source) {
          throw problems.conflict(msg('api.i18n.texty_vychoziho_jazyka_dodava'))
        }
        const incoming = (ctx.body as { messages: Record<string, string> }).messages
        const source = shipped.bundles.get(shipped.source)!
        const errors = Object.entries(incoming).flatMap(([key, text]) =>
          key in source ? checkMessage(source[key]!, text).map((message) => ({ field: `messages.${key}`, message })) : [{ field: `messages.${key}`, message: msg('api.i18n.neznamy_klic') }],
        )
        if (errors.length) throw problems.validation(errors)
        const before = r.messages as Record<string, string>
        const keys = [...new Set([...Object.keys(before), ...Object.keys(incoming)])].filter((k) => before[k] !== incoming[k])
        if (!keys.length) return { status: 200, body: { locale: r.code, messages: own(r), missing_keys: sourceKeys.filter((k) => !(k in own(r))), version: r.messages_version }, headers: { ETag: etag(r.messages_version) } }
        const row = await tx
          .updateTable('i18n.locales')
          .set({ messages: JSON.stringify(incoming), messages_version: r.messages_version + 1, version: r.version + 1, updated_at: new Date(), changed_by: ctx.principal.id, changed_at: new Date() })
          .where('id', '=', r.id)
          .returningAll()
          .executeTakeFirstOrThrow()
        await changed(ctx, row, 'messages_updated', ['messages'])
        const messages = own(row)
        return { status: 200, body: { locale: row.code, messages, missing_keys: sourceKeys.filter((k) => !(k in messages)), version: row.messages_version }, headers: { ETag: etag(row.messages_version) } }
      },

      async getMyPreferences(ctx) {
        const p = await userLocale(ctx.db, ctx.principal.id, await ctx.policies.get<string>('default_locale'))
        const timeZone = await userTimeZone(ctx.db, ctx.principal.id)
        return { status: 200, body: { locale: p.locale, time_zone: timeZone, version: p.version }, headers: { ETag: etag(p.version) } }
      },

      // Volba jazyka se projeví v další odpovědi (ADR-96). Null znamená výchozí jazyk firmy. Časové pásmo (ADR-178) se mění,
      // jen když ho tělo uvádí, null znamená pásmo právního subjektu. Pásmo mimo databázi IANA vrací 422.
      async updateMyPreferences(ctx) {
        const tx = ctx.db as Tx
        const current = await readUserPreferences(tx, ctx.principal.id, true)
        const version = current?.version ?? 1
        requireVersion(ctx.ifMatch, version)
        const b = ctx.body as { locale: string | null; time_zone?: string | null }
        const locale = b.locale
        if (locale !== null && !(await enabledLocales(tx)).includes(locale)) throw problems.validation([{ field: 'locale', message: msg('api.i18n.jazyk_neni_zapnuty') }])
        if (b.time_zone != null && !validTimeZone(b.time_zone)) throw problems.validation([{ field: 'time_zone', message: msg('api.i18n.pasmo_neexistuje') }])
        const timeZone = current?.time_zone ?? null
        const changed: string[] = []
        if (locale !== (current?.locale ?? null)) changed.push('locale')
        if (b.time_zone !== undefined && b.time_zone !== timeZone) changed.push('time_zone')
        if (!changed.length) return { status: 200, body: { locale, time_zone: timeZone, version }, headers: { ETag: etag(version) } }
        if (changed.includes('locale')) await writeUserLocale(tx, ctx.principal.id, locale, version + 1)
        if (changed.includes('time_zone')) await writeUserTimeZone(tx, ctx.principal.id, b.time_zone!, version + 1)
        await writeAudit(tx, { actorType: 'user', actorId: ctx.principal.id, action: 'user.preferences_changed', entityType: 'user', entityId: ctx.principal.id, changedFields: changed, correlationId: ctx.correlationId })
        const next = changed.includes('time_zone') ? b.time_zone! : timeZone
        return { status: 200, body: { locale, time_zone: next, version: version + 1 }, headers: { ETag: etag(version + 1) } }
      },
    },
  }
}
