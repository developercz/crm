import { sql } from 'kysely'
import { chooseLocale, issueMessageKey, renderEmail, validateContent, type AttributeInfo, type RecipientData, type RenderedEmail, type TemplateContent } from '@crm/email-templates'
import { DEFAULT_LIMITS, type ConditionField, type RecordValues } from '@crm/conditions'
import { writeAudit } from '../../platform/audit.js'
import type { Senders } from '../../platform/config.js'
import { normalizeEmail, type TenantKeys } from '../../platform/crypto.js'
import { json, withTenant, type Db, type TenantTx } from '../../platform/db.js'
import { etag, requireVersion } from '../../platform/http.js'
import type { Localization } from '../../platform/i18n.js'
import type { Metrics } from '../../platform/metrics.js'
import type { ApiContext, ModuleDefinition } from '../../platform/modules.js'
import type { PolicyReader } from '../../platform/policies.js'
import { msg, problems, type FieldError } from '../../platform/problem.js'
import { attributeConditionField, type AttributeValue, type AudiencePort, type CatalogAttribute } from '../audience/index.js'
import type { DeliveryPort } from '../delivery/index.js'
import type { SenderIdentity, SettingsPort } from '../settings/index.js'
import type { TenantsPort } from '../tenants/index.js'

// Šablony e-mailů (ADR-258 až ADR-263): strom bloků se společnou kontrolou a vykreslením z balíčku @crm/email-templates,
// neměnné verze s připnutím pro kampaně a uchováním podle politiky, náhled s ukázkovými daty nebo s daty odběratele
// a testovací odeslání na ověřenou adresu přihlášeného přes port poskytovatele. Audit nese jen id a názvy polí, nikdy
// obsah šablony ani údaje odběratele.

// Povinné texty patičky. Jazyk šablony je povolený, jen když je má jeho vlastní balíček, ze zdrojového jazyka se
// nedoplňují, aby e-mail v angličtině neměl českou patičku (ADR-262).
export const FOOTER_KEYS = ['email.footer.notice', 'email.footer.unsubscribe', 'email.footer.preferences'] as const

export type TemplatesPort = {
  // Připnutí verze kampaní: verze se pak nesmaže uchováním a změna šablony kampaň nezmění (ADR-261).
  // Řada připíná verze publikovanou verzí řady, refId je id verze řady (ADR-301).
  pin(tx: TenantTx, input: { templateId: string; version: number; kind: 'campaign' | 'sequence'; refId: string }): Promise<void>
  unpin(tx: TenantTx, input: { templateId: string; version: number; kind: 'campaign' | 'sequence'; refId: string }): Promise<void>
  // Vykreslení připnuté verze pro příjemce v jeho jazykové variantě s odkazy odhlášení a preferencí s tokenem.
  render(tx: TenantTx, input: { templateId: string; version: number; recipient: { locale: string | null; data: RecipientData }; links: { unsubscribe: string; preferences: string } }): Promise<RenderedEmail & { locale: string }>
  // Vykreslení připnuté verze pro odběratele kampaně (ADR-283, ADR-286). Údaje odběratele a atributy s účelem personalizace
  // načte modul sám, atribut bez účelu do proměnné ani podmínky bloku nedá. Vymazaný odběratel ve výsledku chybí.
  // rewriteLink dodá composer s přístrojem měření jen u příjemce se souhlasem s měřením (ADR-292). Šablona měření nenese.
  renderForSubscribers(tx: TenantTx, input: { templateId: string; version: number; subscribers: { id: string; links: { unsubscribe: string; preferences: string }; rewriteLink?: (href: string, linkId: string) => string }[] }): Promise<Map<string, RenderedEmail & { locale: string }>>
  // Kontrola verze pro kampaň: verze existuje a jde vykreslit (ADR-285).
  versionUsable(tx: TenantTx, templateId: string, version: number): Promise<boolean>
  // Platná verze aktivní šablony, null když šablona neexistuje nebo je archivovaná.
  currentVersion(tx: TenantTx, templateId: string): Promise<number | null>
  versionExists(tx: TenantTx, templateId: string, version: number): Promise<boolean>
}

export type TemplatesDeps = {
  db: Db
  keys: TenantKeys
  policies: PolicyReader
  localization: Localization
  metrics: Metrics | null
  publicBaseUrl: string
  senders: Map<string, Senders>
  audience: AudiencePort
  delivery: DeliveryPort
  settings: SettingsPort
  tenants: TenantsPort
}

type TemplateRow = { id: string; name: string; status: string; default_locale: string; locales: string[]; current_version: number; created_at: Date; updated_at: Date; version: number }
const COLUMNS = ['id', 'name', 'status', 'default_locale', 'locales', 'current_version', 'created_at', 'updated_at', 'version'] as const

const summary = (r: TemplateRow) => ({ id: r.id, name: r.name, status: r.status, default_locale: r.default_locale, locales: r.locales, current_version: r.current_version, created_at: r.created_at.toISOString(), updated_at: r.updated_at.toISOString(), version: r.version })

const dayIn = (timeZone: string, now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)

// Sekundy do půlnoci v pásmu tenanta pro Retry-After denního stropu, nejméně minuta.
function secondsToNextDay(timeZone: string, now = new Date()): number {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(now).map((p) => [p.type, p.value]))
  const elapsed = Number(parts.hour) * 3600 + Number(parts.minute) * 60 + Number(parts.second)
  return Math.max(60, 86_400 - elapsed)
}

export function templatesModule(deps: TemplatesDeps): { module: ModuleDefinition; port: TemplatesPort } {
  const publicHost = new URL(deps.publicBaseUrl).hostname
  // Neaktivní odkazy patičky v náhledu a testovacím odeslání. Bez tokenu nic neodhlásí, stránka vrátí chybu.
  const inertLinks = { unsubscribe: `${deps.publicBaseUrl}/v1/public/preferences`, preferences: `${deps.publicBaseUrl}/v1/public/preferences` }

  const footerTexts = (locale: string) => {
    const own = deps.localization.own(locale)
    return own && FOOTER_KEYS.every((k) => typeof own.messages[k] === 'string' && own.messages[k]!.trim()) ? own.code : null
  }

  // Jazyky, které smí šablona mít: politika template_locales a balíček s povinnými texty patičky.
  const allowedLocales = async (tx: TenantTx) => (await deps.policies.get<string[]>(tx, 'template_locales')).filter((l) => footerTexts(l))

  // Atributy s účelem personalizace: proměnné attr.<klíč> a pole podmínek viditelnosti bloků (ADR-266 bod 3, ADR-283).
  const personalization = async (tx: TenantTx) => {
    const attrs = await deps.audience.attributeCatalog(tx, 'personalization')
    const fields: (ConditionField & { personal: boolean })[] = attrs.map((a) => attributeConditionField(a))
    return { attrs, fields }
  }

  const check = async (tx: TenantTx, content: unknown, prefix: string) => {
    const p = await personalization(tx)
    const issues = validateContent(content, {
      allowedLocales: await allowedLocales(tx),
      imageHosts: await deps.policies.get<string[]>(tx, 'template_image_hosts'),
      blockedLinkHosts: [publicHost],
      maxBlocks: await deps.policies.get<number>(tx, 'template_max_blocks'),
      attributes: p.attrs.map((a): AttributeInfo => ({ key: a.key, type: a.type })),
      conditionFields: p.fields,
      conditionLimits: { ...DEFAULT_LIMITS, maxNodes: await deps.policies.get<number>(tx, 'segment_condition_max_nodes') },
    }, prefix)
    if (issues.length) throw problems.validation(issues.map((i): FieldError => ({ field: i.path, message: msg(issueMessageKey(i.code), i.params) })))
    return content as TemplateContent
  }

  // Hodnota atributu pro proměnnou podle jazyka varianty: číslo a datum podle jazyka, okamžik v pásmu tenanta, seznam
  // spojí vykreslovač. Logická hodnota do textu nepatří (ADR-283).
  const attributeText = (a: CatalogAttribute, v: AttributeValue, locale: string, timeZone: string): string | string[] | null => {
    switch (a.type) {
      case 'string':
        return typeof v === 'string' ? v : null
      case 'number':
        return typeof v === 'number' ? new Intl.NumberFormat(locale).format(v) : null
      case 'date':
        // Kalendářní den se neposouvá podle pásma (ADR-180).
        return typeof v === 'string' ? new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(`${v}T00:00:00Z`)) : null
      case 'datetime':
        return typeof v === 'string' ? new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeStyle: 'short', timeZone }).format(new Date(v)) : null
      case 'string_list':
        return Array.isArray(v) ? v.map(String) : null
      default:
        return null
    }
  }

  const formatDate = (locale: string, timeZone: string) => (d: Date) => new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeZone }).format(d)

  // Kontext patičky v jazyce varianty. Bez identifikace odesílatele jen pro náhled s upozorněním.
  const footer = (locale: string, identity: SenderIdentity | null, links: { unsubscribe: string; preferences: string }) => {
    const t = deps.localization.translator(footerTexts(locale) ?? deps.localization.source)
    return {
      notice: identity ? t(msg('email.footer.notice', { legal_name: identity.legalName })) : t(msg('email.footer.identity_missing')),
      identity: identity ? [identity.address, ...(identity.registration ? [identity.registration] : [])] : [],
      unsubscribe: { label: t(msg('email.footer.unsubscribe')), url: links.unsubscribe },
      preferences: { label: t(msg('email.footer.preferences')), url: links.preferences },
    }
  }

  const sampleData = (locale: string): RecipientData => {
    const t = deps.localization.translator(footerTexts(locale) ?? deps.localization.source)
    return { first_name: t(msg('email.sample.first_name')), last_name: t(msg('email.sample.last_name')), email: t(msg('email.sample.email')), confirmed_at: new Date() }
  }

  const render = async (tx: TenantTx, content: TemplateContent, locale: string, data: RecipientData, links: { unsubscribe: string; preferences: string }, preview: boolean, visibility?: { fields: readonly ConditionField[]; values: RecordValues; today: string }, rewriteLink?: (href: string, linkId: string) => string) => {
    const identity = await deps.settings.senderIdentity(tx)
    if (!identity && !preview) throw problems.conflict(msg('api.templates.chybi_identifikace_odesilatele'))
    const tenant = await deps.tenants.info(tx)
    const rendered = renderEmail(content, { locale, data, formatDate: formatDate(locale, tenant.timeZone), footer: footer(locale, identity, links), ...(visibility ? { visibility } : {}), ...(rewriteLink ? { rewriteLink } : {}) })
    return { rendered, identity }
  }

  // Údaje odběratelů pro vykreslení: pevné proměnné, atributy s účelem personalizace jako text a hodnoty pro podmínky.
  const recipients = async (tx: TenantTx, ids: string[]) => {
    const p = await personalization(tx)
    const values = await deps.audience.attributeValues(tx, ids, p.attrs)
    const tenant = await deps.tenants.info(tx)
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: tenant.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
    const out = new Map<string, { locale: string; data: (locale: string) => RecipientData; visibility: { fields: readonly ConditionField[]; values: RecordValues; today: string } }>()
    for (const id of ids) {
      const s = await deps.audience.personalization(tx, id)
      if (!s || s.status !== 'active') continue
      const attrs = values.get(id) ?? {}
      out.set(id, {
        locale: s.locale,
        data: (locale) => {
          const d: RecipientData = { first_name: s.firstName, last_name: s.lastName, email: s.email, confirmed_at: s.confirmedAt }
          for (const a of p.attrs) {
            const v = attrs[`attr.${a.key}`]
            if (v !== undefined) d[`attr.${a.key}`] = attributeText(a, v, locale, tenant.timeZone)
          }
          return d
        },
        visibility: { fields: p.fields, values: attrs, today },
      })
    }
    return out
  }

  const previewBody = (ctx: ApiContext, locale: string, r: RenderedEmail, identityMissing: boolean, evaluated: boolean) => {
    const t = deps.localization.translator(ctx.locale)
    return {
      locale,
      subject: r.subject,
      preheader: r.preheader,
      html: r.html,
      text: r.text,
      warnings: [
        ...r.emptyVariables.map((path) => ({ path, code: 'variable_empty', message: t(msg('api.templates.varovani_promenna_prazdna')) })),
        ...(identityMissing ? [{ path: 'sender_identity', code: 'sender_identity_missing', message: t(msg('api.templates.chybi_identifikace_odesilatele')) }] : []),
        // Náhled s ukázkovými daty ukáže i podmíněné bloky, příjemce je dostane jen při splnění podmínky (ADR-283).
        ...(evaluated ? [] : r.conditionalBlocks.map((path) => ({ path, code: 'conditional_block', message: t(msg('api.templates.varovani_podmineny_blok')) }))),
      ],
      ...(evaluated ? { hidden_blocks: r.hiddenBlocks } : {}),
    }
  }

  const loadTemplate = async (tx: TenantTx, id: string) => ((await tx.selectFrom('templates.templates').select([...COLUMNS]).where('id', '=', id).executeTakeFirst()) as TemplateRow | undefined) ?? null
  const loadVersion = async (tx: TenantTx, id: string, version: number) => (await tx.selectFrom('templates.template_versions').select(['template_id', 'version', 'content', 'locales', 'created_by', 'created_at']).where('template_id', '=', id).where('version', '=', version).executeTakeFirst()) ?? null

  const templateBody = async (tx: TenantTx, t: TemplateRow) => {
    const v = await loadVersion(tx, t.id, t.current_version)
    return { ...summary(t), content: v!.content }
  }

  const pinned = async (tx: TenantTx, templateId: string) => {
    const pins = await tx.selectFrom('templates.version_pins').select('version').where('template_id', '=', templateId).execute()
    const sequencePins = await tx.selectFrom('templates.sequence_pins').select('version').where('template_id', '=', templateId).execute()
    return new Set([...pins, ...sequencePins].map((p) => p.version))
  }

  const port: TemplatesPort = {
    async pin(tx, input) {
      if (!(await loadVersion(tx, input.templateId, input.version))) throw problems.notFound()
      if (input.kind === 'sequence') {
        await tx.insertInto('templates.sequence_pins').values({ tenant_id: tx.tenantId, template_id: input.templateId, version: input.version, ref_id: input.refId }).onConflict((oc) => oc.doNothing()).execute()
        return
      }
      await tx.insertInto('templates.version_pins').values({ tenant_id: tx.tenantId, template_id: input.templateId, version: input.version, kind: input.kind, ref_id: input.refId }).onConflict((oc) => oc.doNothing()).execute()
    },
    async unpin(tx, input) {
      if (input.kind === 'sequence') {
        await tx.deleteFrom('templates.sequence_pins').where('template_id', '=', input.templateId).where('version', '=', input.version).where('ref_id', '=', input.refId).execute()
        return
      }
      await tx.deleteFrom('templates.version_pins').where('template_id', '=', input.templateId).where('version', '=', input.version).where('kind', '=', input.kind).where('ref_id', '=', input.refId).execute()
    },
    async render(tx, input) {
      const v = await loadVersion(tx, input.templateId, input.version)
      if (!v) throw problems.notFound()
      const content = v.content as TemplateContent
      const locale = chooseLocale(content, input.recipient.locale)
      const { rendered } = await render(tx, content, locale, input.recipient.data, input.links, false)
      return { ...rendered, locale }
    },
    async renderForSubscribers(tx, input) {
      const v = await loadVersion(tx, input.templateId, input.version)
      if (!v) throw problems.notFound()
      const content = v.content as TemplateContent
      const data = await recipients(tx, input.subscribers.map((x) => x.id))
      const out = new Map<string, RenderedEmail & { locale: string }>()
      for (const sub of input.subscribers) {
        const r = data.get(sub.id)
        if (!r) continue
        const locale = chooseLocale(content, r.locale)
        const { rendered } = await render(tx, content, locale, r.data(locale), sub.links, false, r.visibility, sub.rewriteLink)
        out.set(sub.id, { ...rendered, locale })
      }
      return out
    },
    async currentVersion(tx, templateId) {
      const t = await loadTemplate(tx, templateId)
      return t && t.status === 'active' ? t.current_version : null
    },
    async versionExists(tx, templateId, version) {
      const t = await loadTemplate(tx, templateId)
      return !!t && t.status === 'active' && !!(await loadVersion(tx, templateId, version))
    },
    async versionUsable(tx, templateId, version) {
      const v = await loadVersion(tx, templateId, version)
      if (!v) return false
      try {
        renderEmail(v.content as TemplateContent, { locale: (v.content as TemplateContent).default_locale, data: {}, formatDate: (d) => d.toISOString(), footer: footer((v.content as TemplateContent).default_locale, null, inertLinks) })
        return true
      } catch {
        return false
      }
    },
  }

  const audit = (ctx: ApiContext, action: string, entityType: string, entityId: string | null, changedFields: string[] = []) =>
    writeAudit(ctx.tx, { actorType: ctx.principal.kind, actorId: ctx.principal.id, action, entityType, entityId, changedFields, correlationId: ctx.correlationId })

  // Testovací odeslání ve workeru. Vykreslí verzi s ukázkovými daty a pošle ji přes port poskytovatele na ověřenou
  // adresu uživatele. Po odeslání nebo přeskočení se adresa vymaže a verze odepne.
  // Testovací odeslání jde bránou odesílání proudem bulk (ADR-263, ADR-276). Obsah se skládá až těsně před odesláním,
  // potlačení a blokaci odesílání hlídá doručení. Adresa příjemce zůstane v templates.test_sends jen do vyřízení.
  const unpinAndClear = (tx: TenantTx, id: string, values: { status: 'sent' | 'skipped'; skip_reason?: string; provider_message_id?: string }) =>
    tx
      .updateTable('templates.test_sends')
      .set({ ...values, recipient: null, sent_at: values.status === 'sent' ? new Date() : null })
      .where('id', '=', id)
      .returning(['template_id', 'version'])
      .executeTakeFirst()
      .then(async (row) => {
        if (row) await tx.deleteFrom('templates.version_pins').where('template_id', '=', row.template_id).where('version', '=', row.version).where('kind', '=', 'test_send').where('ref_id', '=', id).execute()
      })

  deps.delivery.registerComposer('templates.test_send', {
    async compose(tx, entry) {
      const row = await tx.selectFrom('templates.test_sends').select(['template_id', 'version', 'locale', 'recipient', 'status']).where('id', '=', entry.refId!).executeTakeFirst()
      if (!row || row.status !== 'queued' || !row.recipient) return { skip: 'test_send_missing' }
      const v = await loadVersion(tx, row.template_id, row.version)
      if (!v) return { skip: 'version_missing' }
      if (!(await deps.settings.senderIdentity(tx))) return { skip: 'sender_identity_missing' }
      const { rendered } = await render(tx, v.content as TemplateContent, row.locale, sampleData(row.locale), inertLinks, false)
      const t = deps.localization.translator(footerTexts(row.locale) ?? deps.localization.source)
      return { to: row.recipient, subject: t(msg('email.test.subject', { subject: rendered.subject })), text: rendered.text, html: rendered.html }
    },
    async settle(tx, entry, outcome) {
      await unpinAndClear(tx, entry.refId!, outcome.status === 'sent' ? { status: 'sent', provider_message_id: outcome.providerMessageId } : { status: 'skipped', skip_reason: outcome.reason })
      deps.metrics?.messagesSent.inc({ kind: 'template_test', stream: 'bulk', outcome: outcome.status })
    },
  })

  // Uchování verzí (ADR-261): starší verze než template_version_retention_days, která není platná ani připnutá, se smaže.
  // Připnutou verzi chrání i cizí klíč bez kaskády. Hotová testovací odeslání po stejné lhůtě také.
  async function pruneVersions(tenantId: string) {
    await withTenant(deps.db, tenantId, async (tx) => {
      const days = await deps.policies.get<number>(tx, 'template_version_retention_days')
      const cutoff = new Date(Date.now() - days * 86_400_000)
      const deleted = await sql<{ template_id: string; version: number }>`
        DELETE FROM templates.template_versions v
         WHERE v.created_at < ${cutoff}
           AND v.version <> (SELECT t.current_version FROM templates.templates t WHERE t.id = v.template_id)
           AND NOT EXISTS (SELECT 1 FROM templates.version_pins p WHERE p.template_id = v.template_id AND p.version = v.version)
           AND NOT EXISTS (SELECT 1 FROM templates.sequence_pins p WHERE p.template_id = v.template_id AND p.version = v.version)
        RETURNING v.template_id, v.version`.execute(tx)
      const byTemplate = new Map<string, number[]>()
      for (const r of deleted.rows) byTemplate.set(r.template_id, [...(byTemplate.get(r.template_id) ?? []), r.version])
      for (const [templateId, versions] of byTemplate) await writeAudit(tx, { actorType: 'system', actorId: null, action: 'templates.versions_pruned', entityType: 'template', entityId: templateId, changedFields: versions.sort((a, b) => a - b).map(String), correlationId: null })
      await tx.deleteFrom('templates.test_sends').where('status', '<>', 'queued').where('created_at', '<', cutoff).execute()
    })
  }

  return {
    port,
    module: {
      id: 'templates',
      category: 'domain',
      dependsOn: ['tenants', 'settings', 'audience', 'delivery'],
      schema: 'templates',
      operations: {
        async listTemplates(ctx) {
          let q = ctx.tx.selectFrom('templates.templates').select([...COLUMNS])
          if (ctx.query.status) q = q.where('status', '=', String(ctx.query.status))
          const rows = (await q.orderBy('updated_at', 'desc').orderBy('id').execute()) as TemplateRow[]
          return { status: 200, body: { items: rows.map(summary) } }
        },
        async createTemplate(ctx) {
          const b = ctx.body as { name: string; content: unknown }
          const content = await check(ctx.tx, b.content, 'content')
          const row = (await ctx.tx
            .insertInto('templates.templates')
            .values({ tenant_id: ctx.tenantId, name: b.name.trim(), default_locale: content.default_locale, locales: content.locales, created_by: ctx.principal.id })
            .returning([...COLUMNS])
            .executeTakeFirstOrThrow()) as TemplateRow
          await ctx.tx.insertInto('templates.template_versions').values({ tenant_id: ctx.tenantId, template_id: row.id, version: 1, content: json(content), locales: content.locales, created_by: ctx.principal.id }).execute()
          await audit(ctx, 'templates.created', 'template', row.id, ['name', 'content'])
          return { status: 201, body: await templateBody(ctx.tx, row), headers: { ETag: etag(row.version) } }
        },
        async getTemplate(ctx) {
          const t = await loadTemplate(ctx.tx, String(ctx.params.id))
          if (!t) throw problems.notFound()
          return { status: 200, body: await templateBody(ctx.tx, t), headers: { ETag: etag(t.version) } }
        },
        async updateTemplate(ctx) {
          const t = await loadTemplate(ctx.tx, String(ctx.params.id))
          if (!t) throw problems.notFound()
          requireVersion(ctx.ifMatch, t.version)
          const b = ctx.body as { name?: string; status?: string; content?: unknown }
          const set: Record<string, unknown> = {}
          if (b.name !== undefined) set.name = b.name.trim()
          if (b.status !== undefined) set.status = b.status
          if (b.content !== undefined) {
            const content = await check(ctx.tx, b.content, 'content')
            const next = t.current_version + 1
            await ctx.tx.insertInto('templates.template_versions').values({ tenant_id: ctx.tenantId, template_id: t.id, version: next, content: json(content), locales: content.locales, created_by: ctx.principal.id }).execute()
            Object.assign(set, { current_version: next, default_locale: content.default_locale, locales: content.locales })
          }
          const row = (await ctx.tx
            .updateTable('templates.templates')
            .set((eb) => ({ ...set, updated_at: new Date(), version: eb('version', '+', 1) }))
            .where('id', '=', t.id)
            .returning([...COLUMNS])
            .executeTakeFirstOrThrow()) as TemplateRow
          await audit(ctx, b.content !== undefined ? 'templates.version_created' : 'templates.updated', 'template', t.id, [...Object.keys(b), ...(b.content !== undefined ? [`version:${row.current_version}`] : [])])
          return { status: 200, body: await templateBody(ctx.tx, row), headers: { ETag: etag(row.version) } }
        },
        async listTemplateVersions(ctx) {
          const t = await loadTemplate(ctx.tx, String(ctx.params.id))
          if (!t) throw problems.notFound()
          const pins = await pinned(ctx.tx, t.id)
          const rows = await ctx.tx.selectFrom('templates.template_versions').select(['version', 'locales', 'created_by', 'created_at']).where('template_id', '=', t.id).orderBy('version', 'desc').execute()
          return { status: 200, body: { items: rows.map((r) => ({ version: r.version, locales: r.locales, created_at: r.created_at.toISOString(), created_by: r.created_by, current: r.version === t.current_version, pinned: pins.has(r.version) })) } }
        },
        async getTemplateVersion(ctx) {
          const t = await loadTemplate(ctx.tx, String(ctx.params.id))
          const v = t ? await loadVersion(ctx.tx, t.id, Number(ctx.params.version)) : null
          if (!t || !v) throw problems.notFound()
          const pins = await pinned(ctx.tx, t.id)
          return { status: 200, body: { template_id: t.id, version: v.version, locales: v.locales, created_at: v.created_at.toISOString(), created_by: v.created_by, current: v.version === t.current_version, pinned: pins.has(v.version), content: v.content } }
        },
        async listTemplateAttributes(ctx) {
          const p = await personalization(ctx.tx)
          return { status: 200, body: { items: p.attrs.map((a) => ({ key: a.key, type: a.type, label: a.label, personal: a.personal })) } }
        },
        async listTemplateLocales(ctx) {
          const locales = await deps.policies.get<string[]>(ctx.tx, 'template_locales')
          return { status: 200, body: { items: locales.map((locale) => ({ locale, footer_texts: !!footerTexts(locale) })) } }
        },
        async previewTemplate(ctx) {
          const b = ctx.body as { content: unknown; locale?: string }
          const content = await check(ctx.tx, b.content, 'content')
          const locale = b.locale ?? content.default_locale
          if (!content.locales.includes(locale)) throw problems.validation([{ field: 'locale', message: msg('api.templates.jazyk_neni_v_sablone') }])
          const { rendered, identity } = await render(ctx.tx, content, locale, sampleData(locale), inertLinks, true)
          return { status: 200, body: previewBody(ctx, locale, rendered, !identity, false) }
        },
        async previewTemplateForSubscriber(ctx) {
          const b = ctx.body as { content: unknown; subscriber_id: string }
          const content = await check(ctx.tx, b.content, 'content')
          const r = (await recipients(ctx.tx, [b.subscriber_id])).get(b.subscriber_id)
          if (!r) throw problems.notFound()
          const locale = chooseLocale(content, r.locale)
          const { rendered, identity } = await render(ctx.tx, content, locale, r.data(locale), inertLinks, true, r.visibility)
          // Přístup k údajům odběratele se audituje s jeho id, bez obsahu (stejný princip jako ADR-27).
          await audit(ctx, 'templates.previewed_personal', 'subscriber', b.subscriber_id)
          return { status: 200, body: previewBody(ctx, locale, rendered, !identity, true) }
        },
        async sendTemplateTest(ctx) {
          const t = await loadTemplate(ctx.tx, String(ctx.params.id))
          if (!t) throw problems.notFound()
          const b = ctx.body as { version?: number; locale: string }
          const version = b.version ?? t.current_version
          const v = await loadVersion(ctx.tx, t.id, version)
          if (!v) throw problems.notFound()
          if (!v.locales.includes(b.locale)) throw problems.validation([{ field: 'locale', message: msg('api.templates.jazyk_neni_v_sablone') }])
          const recipient = ctx.principal.verifiedEmail ? normalizeEmail(ctx.principal.verifiedEmail) : null
          if (!recipient) throw problems.conflict(msg('api.templates.chybi_overena_adresa'))
          if (!(await deps.settings.senderIdentity(ctx.tx))) throw problems.conflict(msg('api.templates.chybi_identifikace_odesilatele'))
          if (!deps.senders.get(ctx.tenantId)?.bulk) throw problems.conflict(msg('api.templates.odesilatel_neni_nastaven'))
          const tenant = await deps.tenants.info(ctx.tx)
          const limit = await deps.policies.get<number>(ctx.tx, 'template_test_sends_per_user_per_day')
          // Denní strop v pásmu tenanta. Zámek na uživatele, aby souběžné požadavky strop nepřekročily.
          await sql`SELECT pg_advisory_xact_lock(hashtext(${`templates.test:${ctx.tenantId}:${ctx.principal.id}`}))`.execute(ctx.tx)
          const today = dayIn(tenant.timeZone)
          const sent = await sql<{ n: number }>`SELECT count(*)::int AS n FROM templates.test_sends WHERE requested_by = ${ctx.principal.id} AND (created_at AT TIME ZONE ${tenant.timeZone})::date = ${today}::date`.execute(ctx.tx)
          if (sent.rows[0]!.n >= limit) throw problems.rateLimited(secondsToNextDay(tenant.timeZone))
          const row = await ctx.tx.insertInto('templates.test_sends').values({ tenant_id: ctx.tenantId, template_id: t.id, version, locale: b.locale, requested_by: ctx.principal.id, recipient, skip_reason: null, provider_message_id: null, sent_at: null }).returning('id').executeTakeFirstOrThrow()
          await ctx.tx.insertInto('templates.version_pins').values({ tenant_id: ctx.tenantId, template_id: t.id, version, kind: 'test_send', ref_id: row.id }).execute()
          await deps.delivery.submit(ctx.tx, { dedupeKey: `templates.test_send:${row.id}`, stream: 'bulk', kind: 'templates.test_send', refId: row.id })
          await audit(ctx, 'templates.test_send_requested', 'template', t.id, [`version:${version}`])
          return { status: 202, body: { id: row.id, template_id: t.id, version, locale: b.locale, status: 'queued', recipient } }
        },
      },
      jobs: [{ name: 'templates.prune_versions', intervalSeconds: async () => 86_400, run: pruneVersions }],
    },
  }
}

