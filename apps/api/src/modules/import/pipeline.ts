import { sql } from 'kysely'
import type { Tx } from '../../platform/db.js'
import type { ImportConfig } from '../../platform/config.js'
import type { JobContext, OwnTransactionContext, OwnTransactionJob } from '../../platform/scheduler.js'
import type { ImportWriter, RecordOrigin } from '../../platform/origin.js'
import { ProblemError } from '../../platform/problem.js'
import { allowedCurrencies } from '../../platform/money.js'
import { OutboundDeferred } from '../../platform/outbound.js'
import { accountNames, accountsByOrigin, contactsByOrigin, defaultLegalEntityId, importAccount, importContact, type ImportedContactState } from '../core/index.js'
import { importLead, leadsByOrigin } from '../leads/index.js'
import { dealsByOrigin, importDeal, stageTargets } from '../deals/index.js'
import { activitiesByOrigin, ensureActivityPartitions, recordSourceActivity } from '../activities/index.js'
import { importTask, tasksByOrigin } from '../tasks/index.js'
import { detectImported } from '../dedupe/index.js'
import { SourceError, type ImportAdapter, type ImportObject, type SourceCatalog, type SourceLeadConversion, type SourceLinks, type SourcePage, type SourceRecord } from './adapters/types.js'
import { withDefaults, type MappingDocument } from './mapping.js'
import { publishRunCompleted, type ObjectCounts, type RunCounts, type RunRow, type RunScope } from './runs.js'
import { normalizeEmail, normalizeIco, snippet, toAmount, toE164, toLocale } from './normalize.js'
import { customPlan, customProperties, customValues, type CustomPlan } from './custom.js'
import type { CustomObject } from './mapping.js'
import type { CustomEntity } from '../../platform/custom-fields.js'
import type { RecordFieldCatalog } from '../../platform/contract.js'
import { loadRuleSet, violatedRuleIds, type RuleSet } from '../../platform/validation-rules.js'

// Po sobě jdoucí průchody s přechodnou chybou zdroje, po kterých běh selže.
const MAX_FAILURES = 5

type Issue = { severity: 'error' | 'warning'; object: string; sourceObject: string | null; sourceId: string | null; field: string | null; code: string }
type Stop = { reason: 'unmapped_stage' | 'unmapped_owner' | 'stage_inconsistent'; issue: Issue }
// Výsledek záznamu. created u zkušebního běhu znamená, že by záznam vznikl.
type Outcome = 'created' | 'existing' | 'failed' | 'locked' | 'out_of_scope'

class StopRun extends Error {
  constructor(readonly stop: Stop) {
    super(stop.reason)
  }
}

// Stav stránky: odkazy na existující záznamy podle původu a seznam záznamů, které by zkušební běh založil.
type Resolved = {
  accounts: Map<string, { id: string; active: boolean }>
  contacts: Map<string, ImportedContactState>
  leads: Map<string, { id: string; active: boolean; locked: boolean; anonymized: boolean }>
  deals: Map<string, string>
  planned: Set<string>
  // Záznamy stránky, které už import dřív založil, podle objektu a id ve zdroji.
  existing: Set<string>
}

// Z katalogu zdroje pro stránku: uzavřené a vyhrané fáze obchodu, hlavní měna a pipeline cílových fází CRM.
type PageCatalog = { closedStages: Set<string>; wonStages: Set<string>; currency: string | null; stagePipelines: Map<string, string> }

type PageContext = {
  tx: Tx
  w: ImportWriter
  run: RunRow
  scope: RunScope
  mapping: MappingDocument
  catalog: PageCatalog
  system: string
  names: ImportAdapter['objectNames']
  resolved: Resolved
  counts: ObjectCounts
  issues: Issue[]
  // Odkazy převedených leadů stránky, zapíší se po stránce v obou režimech.
  conversions: { leadId: string; to: SourceLeadConversion }[]
  dry: boolean
  // Mapování vlastních polí podle metadat při zpracování stránky a odkazy na záznamy ověřené podle původu (ADR-204).
  custom: CustomPlan
  verified: Set<string>
  // Přehled porušení validačních pravidel ve zkušebním běhu: pravidla entity načtená jednou za stránku a počty (ADR-204).
  rules: { catalog: RecordFieldCatalog | null; sets: Map<CustomEntity, RuleSet>; today: string; counts: Map<string, { entity: CustomEntity; count: number }> }
}

const OBJECT_ENTITY: Record<CustomObject, CustomEntity> = { accounts: 'account', contacts: 'contact', leads: 'lead', deals: 'deal' }

// Hodnoty vlastních polí záznamu zdroje. Nepřevedená hodnota je varování u pole custom.<klíč> a záznam se převede bez ní (ADR-204).
async function customFor(ctx: PageContext, r: SourceRecord, object: CustomObject, currency: string | null): Promise<Record<string, unknown>> {
  const targets = ctx.custom.get(object)
  if (!targets?.length || !r.custom) return {}
  const out = await customValues(
    ctx.tx,
    ctx.w.policies,
    targets,
    r.custom,
    {
      currency,
      owners: ctx.mapping.owners,
      record: async (entity, sourceId) => {
        const kind: keyof SourceLinks = entity === 'account' ? 'accounts' : entity === 'contact' ? 'contacts' : entity === 'lead' ? 'leads' : 'deals'
        const object = ctx.names[kind]
        let id: string | null = null
        if (entity === 'deal') id = (await dealsByOrigin(ctx.tx, ctx.system, object, [sourceId])).get(sourceId) ?? null
        else {
          const found =
            entity === 'account' ? { locked: false, anonymized: false, ...(await accountsByOrigin(ctx.tx, ctx.system, object, [sourceId])).get(sourceId) }
            : entity === 'contact' ? (await contactsByOrigin(ctx.tx, ctx.system, object, [sourceId])).get(sourceId)
            : (await leadsByOrigin(ctx.tx, ctx.system, object, [sourceId])).get(sourceId)
          if (found?.id && found.active && !found.locked && !found.anonymized) id = found.id
        }
        if (id) {
          ctx.verified.add(id)
          return id
        }
        // Ve zkušebním běhu může odkazovaný záznam založit dřívější stránka, kterou běh vrátil zpět.
        if (ctx.dry && (await ctx.tx.selectFrom('import.run_planned').select('source_id').where('run_id', '=', ctx.run.id).where('source_object', '=', object).where('source_id', '=', sourceId).executeTakeFirst())) return 'deferred'
        return null
      },
    },
    ctx.verified,
  )
  for (const i of out.issues) issue(ctx, r, 'warning', i.field, i.code)
  return out.values
}

// Porušená pravidla záznamu, který by zkušební běh založil. Jen počty podle pravidla, žádné hodnoty (ADR-204).
async function countViolations(ctx: PageContext, entity: CustomEntity, view: () => Promise<Record<string, unknown>>) {
  if (!ctx.dry) return
  if (!ctx.rules.catalog) throw new Error('Přehled porušení pravidel ve zkušebním běhu potřebuje katalog polí záznamu z kontraktu')
  let set = ctx.rules.sets.get(entity)
  if (!set) {
    set = await loadRuleSet(ctx.tx, ctx.rules.catalog, entity)
    ctx.rules.sets.set(entity, set)
  }
  if (!set.defs.some((d) => d.operations.includes('create'))) return
  for (const id of violatedRuleIds(set, 'create', null, await view(), ctx.rules.today)) {
    const c = ctx.rules.counts.get(id) ?? { entity, count: 0 }
    c.count++
    ctx.rules.counts.set(id, c)
  }
}

// Počty porušení pravidel uložené u běhu, sloučené s počty stránky.
export type StoredViolation = { rule_id: string; entity: CustomEntity; count: number }
function mergeViolations(stored: StoredViolation[], page: Map<string, { entity: CustomEntity; count: number }>): StoredViolation[] {
  const out = new Map(stored.map((v) => [v.rule_id, { ...v }]))
  for (const [id, v] of page) {
    const cur = out.get(id)
    if (cur) cur.count += v.count
    else out.set(id, { rule_id: id, entity: v.entity, count: v.count })
  }
  return [...out.values()]
}

const key = (pipelineId: string | null, stageId: string | null) => `${pipelineId ?? ''}\u0000${stageId ?? ''}`
const plannedKey = (object: string, id: string) => `${object}\u0000${id}`

function issue(ctx: PageContext, r: SourceRecord, severity: Issue['severity'], field: string | null, code: string) {
  ctx.issues.push({ severity, object: r.kind, sourceObject: r.object, sourceId: r.id, field, code })
}

// Vlastník zdroje na uživatele CRM podle mapování, jinak výchozí vlastník běhu. Nemapovaný vlastník ostrý běh zastaví,
// ve zkušebním běhu je to problém záznamu (zadání C6). nullable připouští záznam bez vlastníka, například lead.
function owner(ctx: PageContext, r: SourceRecord, nullable = false): string | null | undefined {
  if (r.ownerId === null && nullable) return null
  const mapped = r.ownerId !== null ? ctx.mapping.owners.find((o) => o.source_owner_id === r.ownerId)?.user_id : undefined
  if (mapped) return mapped
  if (ctx.run.default_owner_id) return ctx.run.default_owner_id
  const problem: Issue = { severity: 'error', object: 'owner', sourceObject: null, sourceId: r.ownerId, field: null, code: 'api.import.vlastnik_nemapovany' }
  if (!ctx.dry) throw new StopRun({ reason: 'unmapped_owner', issue: problem })
  issue(ctx, r, 'error', 'owner', 'api.import.vlastnik_nemapovany')
  return undefined
}

function unmappedStage(ctx: PageContext, r: SourceRecord, object: 'deal_stage' | 'lead_stage', stageId: string | null) {
  const problem: Issue = { severity: 'error', object, sourceObject: null, sourceId: stageId, field: null, code: 'api.import.faze_nemapovana' }
  if (!ctx.dry) throw new StopRun({ reason: 'unmapped_stage', issue: problem })
  issue(ctx, r, 'error', 'stage', 'api.import.faze_nemapovana')
}

const isPlanned = (ctx: PageContext, kind: keyof SourceLinks, id: string) => ctx.resolved.planned.has(plannedKey(ctx.names[kind], id))

// První aktivní firma z vazeb. planned znamená, že ji založí dřívější stránka zkušebního běhu.
function firstAccount(ctx: PageContext, ids: string[]): { id: string | null; planned: boolean; missing: boolean } {
  for (const i of ids) {
    const a = ctx.resolved.accounts.get(i)
    if (a?.active) return { id: a.id, planned: false, missing: false }
  }
  const planned = ctx.dry && ids.some((i) => isPlanned(ctx, 'accounts', i))
  return { id: null, planned, missing: ids.length > 0 && !planned }
}

async function processAccount(ctx: PageContext, r: Extract<SourceRecord, { kind: 'accounts' }>): Promise<Outcome> {
  if (!r.name) return issue(ctx, r, 'error', 'name', 'api.import.chybi_nazev'), 'failed'
  if (r.name.length > 200) return issue(ctx, r, 'error', 'name', 'api.import.prilis_dlouhe'), 'failed'
  const ico = normalizeIco(r.ico)
  if (r.ico && !ico) issue(ctx, r, 'warning', 'ico', 'api.import.neplatne_ico')
  const ownerId = owner(ctx, r)
  if (!ownerId) return 'failed'
  const custom = await customFor(ctx, r, 'accounts', ctx.catalog.currency)
  const out = await importAccount(ctx.w, { name: r.name, ico, owner_id: ownerId, custom }, origin(ctx, r))
  if (out.result === 'existing') return 'existing'
  await countViolations(ctx, 'account', out.view)
  if (out.icoHolderId) issue(ctx, r, 'warning', 'ico', 'api.import.ico_ma_jina_firma')
  const d = await detectImported(ctx.tx, 'account', out.id, out.icoHolderId ? [{ id: out.icoHolderId, score: 1 }] : [])
  ctx.counts.dedupe_candidates += d.candidates
  return 'created'
}

// Jazyk komunikace ze zdroje (ADR-253). Nepřijatou hodnotu běh vynechá s varováním bez hodnoty a záznam převede (ADR-204 bod 3).
function localeFor(ctx: PageContext, r: SourceRecord, object: 'contacts' | 'leads'): string | null {
  if (!r.locale) return null
  const locale = toLocale(r.locale, ctx.mapping.preferred_locale[object]?.value_map)
  if (!locale) issue(ctx, r, 'warning', 'preferred_locale', 'api.import.jazyk_nejde_prevest')
  return locale
}

async function processContact(ctx: PageContext, r: Extract<SourceRecord, { kind: 'contacts' }>): Promise<Outcome> {
  if (!r.lastName) return issue(ctx, r, 'error', 'last_name', 'api.import.chybi_prijmeni'), 'failed'
  if (r.lastName.length > 100) return issue(ctx, r, 'error', 'last_name', 'api.import.prilis_dlouhe'), 'failed'
  if (r.firstName && r.firstName.length > 100) return issue(ctx, r, 'error', 'first_name', 'api.import.prilis_dlouhe'), 'failed'
  const email = normalizeEmail(r.email)
  if (r.email && !email) issue(ctx, r, 'warning', 'email', 'api.import.neplatny_email')
  const phone = toE164(r.phone, ctx.run.default_phone_prefix)
  if (r.phone && !phone) issue(ctx, r, 'warning', 'phone', 'api.import.neplatny_telefon')
  const account = firstAccount(ctx, r.links.accounts)
  if (account.missing) issue(ctx, r, 'warning', 'account_id', 'api.import.firma_nenalezena')
  const ownerId = owner(ctx, r)
  if (!ownerId) return 'failed'
  const custom = await customFor(ctx, r, 'contacts', ctx.catalog.currency)
  const preferred_locale = localeFor(ctx, r, 'contacts')
  const out = await importContact(ctx.w, { account_id: account.id, first_name: r.firstName, last_name: r.lastName, email, phone, owner_id: ownerId, custom, preferred_locale }, origin(ctx, r))
  if (out.result === 'existing') return 'existing'
  await countViolations(ctx, 'contact', out.view)
  ctx.counts.dedupe_candidates += (await detectImported(ctx.tx, 'contact', out.id)).candidates
  return 'created'
}

// Lead nese osobu přímo: u HubSpotu kontakt ve fázi životního cyklu lead (ADR-160), u Salesforce objekt Lead. Název firmy
// je z leadu, jinak z převedené firmy, na kterou je lead ve zdroji navázaný. Převedený lead Salesforce se nepřevádí, jen se
// zapíše odkaz na jeho kontakt, firmu a obchod ve zdroji a lead se započte jako mimo rozsah (ADR-143, C7).
async function processLead(ctx: PageContext, r: Extract<SourceRecord, { kind: 'leads' }>): Promise<Outcome> {
  if (r.converted) {
    ctx.conversions.push({ leadId: r.id, to: r.converted })
    return 'out_of_scope'
  }
  const p = r.person
  const target = ctx.mapping.lead_stages.find((m) => key(m.source_pipeline_id, m.source_stage_id) === key(r.pipelineId, r.stageId))
  if (!target) return unmappedStage(ctx, r, 'lead_stage', r.stageId), 'failed'
  if (!p.lastName) return issue(ctx, r, 'error', 'last_name', 'api.import.chybi_prijmeni'), 'failed'
  if (p.lastName.length > 100) return issue(ctx, r, 'error', 'last_name', 'api.import.prilis_dlouhe'), 'failed'
  if (p.firstName && p.firstName.length > 100) return issue(ctx, r, 'error', 'first_name', 'api.import.prilis_dlouhe'), 'failed'
  let companyName = p.companyName
  if (!companyName) {
    const account = firstAccount(ctx, r.links.accounts)
    companyName = account.id ? ((await accountNames(ctx.tx, [account.id])).get(account.id) ?? null) : null
  }
  if (companyName && companyName.length > 200) {
    issue(ctx, r, 'warning', 'company_name', 'api.import.nazev_firmy_vynechan')
    companyName = null
  }
  const email = normalizeEmail(p.email)
  if (p.email && !email) issue(ctx, r, 'warning', 'email', 'api.import.neplatny_email')
  const phone = toE164(p.phone, ctx.run.default_phone_prefix)
  if (p.phone && !phone) issue(ctx, r, 'warning', 'phone', 'api.import.neplatny_telefon')
  const ownerId = owner(ctx, r, true)
  if (ownerId === undefined) return 'failed'
  // Lead HubSpotu je kontakt ve fázi lead (ADR-160), jeho vlastnosti se mapují na pole leadu podle mapování leads.
  const custom = await customFor(ctx, r, 'leads', ctx.catalog.currency)
  const preferred_locale = localeFor(ctx, r, 'leads')
  const out = await importLead(
    ctx.w,
    { first_name: p.firstName, last_name: p.lastName, company_name: companyName, email, phone, owner_id: ownerId, status: target.status, disqualification_reason_code: target.disqualification_reason_code, custom, preferred_locale },
    origin(ctx, r),
  )
  if (out.result === 'existing') return 'existing'
  await countViolations(ctx, 'lead', out.view)
  ctx.counts.dedupe_candidates += (await detectImported(ctx.tx, 'lead', out.id)).candidates
  return 'created'
}

// Nesoulad záznamu s katalogem (zadání C7.5): otevřený záznam zdroje ve fázi, kterou katalog uvádí jako uzavřenou nebo
// vyhranou, nebo uzavřený záznam ve fázi otevřené. Cílová fáze CRM je vždy otevřená (mapování), takže převod by změnil
// stav obchodu. Ostrý běh se zastaví, zkušební běh to hlásí jako problém.
function stageInconsistent(ctx: PageContext, r: Extract<SourceRecord, { kind: 'deals' }>): boolean {
  const k = key(r.pipelineId, r.stageId)
  const closed = r.closed !== null && r.closed !== ctx.catalog.closedStages.has(k)
  const won = r.won !== null && r.won !== ctx.catalog.wonStages.has(k)
  if (!closed && !won) return false
  const problem: Issue = { severity: 'error', object: 'deal_stage', sourceObject: null, sourceId: r.stageId, field: r.pipelineId, code: 'api.import.faze_nesouhlasi' }
  if (!ctx.dry) throw new StopRun({ reason: 'stage_inconsistent', issue: problem })
  issue(ctx, r, 'error', 'stage', 'api.import.faze_nesouhlasi')
  return true
}

async function processDeal(ctx: PageContext, r: Extract<SourceRecord, { kind: 'deals' }>): Promise<Outcome> {
  if (stageInconsistent(ctx, r)) return 'failed'
  // Výchozí rozsah jsou otevřené obchody (ADR-146). Uzavřenost uvádí zdroj u záznamu, jinak u fáze.
  if (r.closed ?? ctx.catalog.closedStages.has(key(r.pipelineId, r.stageId))) return 'out_of_scope'
  const target = ctx.mapping.deal_stages.find((m) => key(m.source_pipeline_id, m.source_stage_id) === key(r.pipelineId, r.stageId))
  if (!target) return unmappedStage(ctx, r, 'deal_stage', r.stageId), 'failed'
  const pipelineId = ctx.catalog.stagePipelines.get(target.stage_id)
  if (!pipelineId) return issue(ctx, r, 'error', 'stage', 'api.import.cilova_faze_neexistuje'), 'failed'
  if (!r.name) return issue(ctx, r, 'error', 'name', 'api.import.chybi_nazev'), 'failed'
  if (r.name.length > 200) return issue(ctx, r, 'error', 'name', 'api.import.prilis_dlouhe'), 'failed'
  const amount = toAmount(r.amount)
  if (amount === null) return issue(ctx, r, 'error', 'amount', 'api.import.neplatna_castka'), 'failed'
  const currency = r.currency ?? ctx.catalog.currency
  // Jen měna z politiky allowed_currencies v okamžiku zpracování stránky (ADR-181).
  if (!currency || !(await allowedCurrencies(ctx.w.policies)).includes(currency)) return issue(ctx, r, 'error', 'currency', 'api.import.nepodporovana_mena'), 'failed'
  const account = firstAccount(ctx, r.links.accounts)
  const ownerId = owner(ctx, r)
  if (!ownerId) return 'failed'
  // Hodnoty se převedou i u obchodu firmy, kterou založí dřívější stránka zkušebního běhu, aby zkušební běh ukázal jejich problémy.
  const custom = await customFor(ctx, r, 'deals', currency)
  if (!account.id) {
    if (account.planned) return 'created'
    return issue(ctx, r, 'error', 'account_id', 'api.import.obchod_bez_firmy'), 'failed'
  }
  const contact = r.links.contacts.map((i) => ctx.resolved.contacts.get(i)).find(Boolean)
  let contactId: string | null = null
  if (contact?.active && !contact.locked) contactId = contact.id
  else if (contact) issue(ctx, r, 'warning', 'primary_contact_id', 'api.import.osoba_zamcena_nebo_vymazana')
  const out = await importDeal(
    ctx.w,
    { name: r.name, account_id: account.id, primary_contact_id: contactId, pipeline_id: pipelineId, stage_id: target.stage_id, amount: { amount, currency }, expected_close_date: r.closeDate, owner_id: ownerId, custom },
    origin(ctx, r),
  )
  if (out.result === 'created') await countViolations(ctx, 'deal', out.view)
  return out.result
}

// Aktivita patří aspoň k jednomu převedenému záznamu. Na zamčený nebo anonymizovaný kontakt či lead se nepřevede (ADR-98).
async function processActivity(ctx: PageContext, r: Extract<SourceRecord, { kind: 'activities' }>): Promise<Outcome> {
  if (!r.occurredAt) return issue(ctx, r, 'error', 'occurred_at', 'api.import.chybi_cas'), 'failed'
  if (r.occurredAt.toISOString().slice(0, 10) < ctx.scope.activities_since) return 'out_of_scope'
  const links = resolveLinks(ctx, r.links)
  if (links.erased) return issue(ctx, r, 'warning', 'contact', 'api.import.osoba_zamcena_nebo_vymazana'), 'locked'
  const ownerId = owner(ctx, r)
  if (!ownerId) return 'failed'
  if (!links.accountId && !links.contactId && !links.dealId && !links.leadId) {
    if (links.planned) return 'created'
    return issue(ctx, r, 'error', 'links', 'api.import.aktivita_bez_zaznamu'), 'failed'
  }
  const out = await recordSourceActivity(
    ctx.tx,
    {
      kind: r.activityKind,
      occurredAt: r.occurredAt,
      subject: snippet(r.subject, 300),
      bodySnippet: snippet(r.body, 1000),
      accountId: links.accountId,
      contactId: links.contactId,
      dealId: links.dealId,
      leadId: links.leadId,
      actorId: ownerId,
      durationSeconds: r.durationSeconds,
      origin: origin(ctx, r),
    },
    { events: null, actor: { type: 'user', id: ctx.run.created_by }, correlationId: ctx.w.correlationId, importRunId: ctx.run.id },
  )
  return out.result === 'duplicate' ? 'existing' : out.result
}

async function processTask(ctx: PageContext, r: Extract<SourceRecord, { kind: 'tasks' }>): Promise<Outcome> {
  // Převádějí se jen otevřené úkoly (ADR-146).
  if (!r.open) return 'out_of_scope'
  if (!r.title) return issue(ctx, r, 'error', 'title', 'api.import.chybi_nazev'), 'failed'
  if (!r.dueAt) return issue(ctx, r, 'error', 'due_at', 'api.import.chybi_cas'), 'failed'
  const links = resolveLinks(ctx, r.links)
  if (links.erased) return issue(ctx, r, 'warning', 'contact', 'api.import.osoba_zamcena_nebo_vymazana'), 'locked'
  const ownerId = owner(ctx, r)
  if (!ownerId) return 'failed'
  // Úkol má nejvýš jeden navázaný záznam, přednost má obchod, pak firma a lead.
  const related = links.dealId ? { deal_id: links.dealId } : links.accountId ? { account_id: links.accountId } : links.leadId ? { lead_id: links.leadId } : {}
  const out = await importTask(ctx.w, { title: snippet(r.title, 200)!, due_at: r.dueAt, assignee_id: ownerId, related }, origin(ctx, r))
  return out.result
}

function resolveLinks(ctx: PageContext, l: SourceLinks) {
  const contact = l.contacts.map((i) => ctx.resolved.contacts.get(i)).find(Boolean)
  const lead = l.leads.map((i) => ctx.resolved.leads.get(i)).find(Boolean)
  const erased = !!(contact && (contact.locked || contact.anonymized)) || !!(lead && (lead.locked || lead.anonymized))
  const account = firstAccount(ctx, l.accounts)
  const dealId = l.deals.map((i) => ctx.resolved.deals.get(i)).find(Boolean) ?? null
  const planned = ctx.dry && ((Object.keys(l) as (keyof SourceLinks)[]).some((k) => l[k].some((i) => isPlanned(ctx, k, i))))
  return { erased, accountId: account.id, contactId: contact?.active ? contact.id : null, leadId: lead?.active ? lead.id : null, dealId, planned }
}

const origin = (ctx: PageContext, r: SourceRecord): RecordOrigin => ({ system: ctx.system, object: r.object, id: r.id })

async function processRecord(ctx: PageContext, r: SourceRecord): Promise<Outcome> {
  // Už převedený záznam se nemění ani znovu neověřuje, jen se započte (zadání C6). Platí i pro sloučený a anonymizovaný.
  if (ctx.resolved.existing.has(plannedKey(r.object, r.id))) return 'existing'
  switch (r.kind) {
    case 'accounts':
      return processAccount(ctx, r)
    case 'contacts':
      return processContact(ctx, r)
    case 'leads':
      return processLead(ctx, r)
    case 'deals':
      return processDeal(ctx, r)
    case 'activities':
      return processActivity(ctx, r)
    case 'tasks':
      return processTask(ctx, r)
  }
}

// Chyba zápisu jako problém záznamu s klíčem textu domény, bez hodnot (ADR-110, ADR-143).
function problemIssues(ctx: PageContext, r: SourceRecord, e: unknown): boolean {
  if (e instanceof ProblemError) {
    if (e.errors?.length) for (const f of e.errors) issue(ctx, r, 'error', f.field, f.message.key)
    else issue(ctx, r, 'error', null, e.detail?.key ?? `api.problem.${e.slug.replaceAll('-', '_')}`)
    return true
  }
  // Porušené omezení databáze, které validace importu nezachytila. Zapíše se jen název omezení.
  const code = (e as { code?: unknown })?.code
  if (typeof code === 'string' && code.startsWith('23')) {
    issue(ctx, r, 'error', (e as { constraint?: string }).constraint ?? null, 'api.import.zaznam_neprosel_kontrolou')
    return true
  }
  return false
}

// Vazby na převedený lead zdroje doplní o kontakt, firmu a obchod, na které lead ve zdroji převedl (C7). Doplněné id jdou
// za původní vazby, takže přímá vazba má přednost. Vrací nové záznamy, vstup nemění.
async function expandConversions(tx: Tx, system: string, records: SourceRecord[]): Promise<SourceRecord[]> {
  const leadIds = [...new Set(records.flatMap((r) => ('links' in r ? r.links.leads : [])))]
  if (!leadIds.length) return records
  const conversions = new Map<string, { contact_id: string | null; account_id: string | null; deal_id: string | null }>()
  for (let i = 0; i < leadIds.length; i += 500) {
    const rows = await tx.selectFrom('import.lead_conversions').select(['lead_id', 'contact_id', 'account_id', 'deal_id']).where('system', '=', system).where('lead_id', 'in', leadIds.slice(i, i + 500)).execute()
    for (const c of rows) conversions.set(c.lead_id, c)
  }
  if (!conversions.size) return records
  const add = (list: string[], id: string | null) => (id && !list.includes(id) ? [...list, id] : list)
  return records.map((r) => {
    if (!('links' in r)) return r
    let links = r.links
    for (const l of r.links.leads) {
      const c = conversions.get(l)
      if (c) links = { ...links, contacts: add(links.contacts, c.contact_id), accounts: add(links.accounts, c.account_id), deals: add(links.deals, c.deal_id) }
    }
    return links === r.links ? r : { ...r, links }
  })
}

async function writeConversions(tx: Tx, system: string, conversions: PageContext['conversions']) {
  for (let i = 0; i < conversions.length; i += 500) {
    await tx
      .insertInto('import.lead_conversions')
      .values(conversions.slice(i, i + 500).map((c) => ({ system, lead_id: c.leadId, contact_id: c.to.contactId, account_id: c.to.accountId, deal_id: c.to.dealId })))
      .onConflict((oc) => oc.columns(['system', 'lead_id']).doUpdateSet((eb) => ({ contact_id: eb.ref('excluded.contact_id'), account_id: eb.ref('excluded.account_id'), deal_id: eb.ref('excluded.deal_id') })))
      .execute()
  }
}

async function resolve(tx: Tx, run: RunRow, system: string, names: ImportAdapter['objectNames'], records: SourceRecord[]): Promise<Resolved> {
  const ids = { accounts: new Set<string>(), contacts: new Set<string>(), deals: new Set<string>(), leads: new Set<string>() }
  for (const r of records) if ('links' in r) for (const k of Object.keys(ids) as (keyof SourceLinks)[]) for (const i of r.links[k]) ids[k].add(i)
  const planned = new Set<string>()
  if (run.mode === 'dry_run') {
    const wanted = (Object.keys(ids) as (keyof SourceLinks)[]).flatMap((k) => [...ids[k]].map((i) => [names[k], i] as const))
    for (let i = 0; i < wanted.length; i += 500) {
      const chunk = wanted.slice(i, i + 500)
      const rows = await tx
        .selectFrom('import.run_planned')
        .select(['source_object', 'source_id'])
        .where('run_id', '=', run.id)
        .where((eb) => eb.or(chunk.map(([o, s]) => eb.and([eb('source_object', '=', o), eb('source_id', '=', s)]))))
        .execute()
      for (const p of rows) planned.add(plannedKey(p.source_object, p.source_id))
    }
  }
  const existing = new Set<string>()
  const byObject = new Map<string, { kind: ImportObject; ids: string[] }>()
  for (const r of records) {
    const entry = byObject.get(r.object) ?? { kind: r.kind, ids: [] }
    entry.ids.push(r.id)
    byObject.set(r.object, entry)
  }
  for (const [object, { kind, ids: own }] of byObject) {
    const found =
      kind === 'accounts' ? await accountsByOrigin(tx, system, object, own)
      : kind === 'contacts' ? await contactsByOrigin(tx, system, object, own)
      : kind === 'leads' ? await leadsByOrigin(tx, system, object, own)
      : kind === 'deals' ? await dealsByOrigin(tx, system, object, own)
      : kind === 'activities' ? await activitiesByOrigin(tx, system, object, own)
      : await tasksByOrigin(tx, system, object, own)
    for (const id of found.keys()) existing.add(plannedKey(object, id))
  }
  return {
    existing,
    accounts: await accountsByOrigin(tx, system, names.accounts, [...ids.accounts]),
    contacts: await contactsByOrigin(tx, system, names.contacts, [...ids.contacts]),
    leads: await leadsByOrigin(tx, system, names.leads, [...ids.leads]),
    deals: await dealsByOrigin(tx, system, names.deals, [...ids.deals]),
    planned,
  }
}

async function writeIssues(tx: Tx, runId: string, issues: Issue[]) {
  for (let i = 0; i < issues.length; i += 500) {
    await tx
      .insertInto('import.run_issues')
      .values(issues.slice(i, i + 500).map((x) => ({ run_id: runId, severity: x.severity, object: x.object, source_object: x.sourceObject, source_id: x.sourceId, field: x.field, code: x.code })))
      .execute()
  }
}

// Ukončení běhu: stav, čas, úklid plánovaných záznamů, audit a u ostrého běhu jediná událost o dokončení (ADR-143).
async function finish(jc: JobContext, run: RunRow, status: 'completed' | 'stopped' | 'failed', fields: { stop_reason?: string; error_code?: string; counts?: RunCounts; issues?: number }) {
  const updated = await jc.tx
    .updateTable('import.runs')
    .set({
      status,
      stop_reason: fields.stop_reason ?? null,
      error_code: fields.error_code ?? null,
      finished_at: new Date(),
      ...(fields.counts ? { counts: JSON.stringify(fields.counts) } : {}),
      issue_count: run.issue_count + (fields.issues ?? 0),
      version: run.version + 1,
    })
    .where('id', '=', run.id)
    .returningAll()
    .executeTakeFirstOrThrow()
  await jc.tx.deleteFrom('import.run_planned').where('run_id', '=', run.id).execute()
  await jc.audit(`import.run_${status}`, 'import_run', run.id, [], fields.stop_reason ?? fields.error_code ?? null)
  await publishRunCompleted((e) => jc.event(e), updated)
  return updated
}

// Úplnost mapování proti katalogu zdroje (ADR-143). Otevřená nebo neznámá fáze zdroje bez mapování na existující otevřenou
// fázi CRM je problém, v ostrém běhu běh zastaví před prvním zápisem.
async function preflight(tx: Tx, run: RunRow, scope: RunScope, mapping: MappingDocument, catalog: SourceCatalog): Promise<Issue[]> {
  const issues: Issue[] = []
  const targets = await stageTargets(tx, mapping.deal_stages.map((m) => m.stage_id))
  if (scope.objects.includes('deals')) {
    for (const p of catalog.dealPipelines.filter((x) => !x.archived)) {
      for (const s of p.stages.filter((x) => !x.archived && x.closed !== true)) {
        const m = mapping.deal_stages.find((x) => key(x.source_pipeline_id, x.source_stage_id) === key(p.id, s.id))
        const t = m && targets.get(m.stage_id)
        if (!m) issues.push({ severity: 'error', object: 'deal_stage', sourceObject: null, sourceId: s.id, field: p.id, code: 'api.import.faze_nemapovana' })
        else if (!t || t.archived || !t.open) issues.push({ severity: 'error', object: 'deal_stage', sourceObject: null, sourceId: s.id, field: p.id, code: 'api.import.cilova_faze_neexistuje' })
      }
    }
  }
  if (scope.objects.includes('leads')) {
    for (const p of catalog.leadPipelines.filter((x) => !x.archived)) {
      for (const s of p.stages.filter((x) => !x.archived)) {
        if (!mapping.lead_stages.some((x) => key(x.source_pipeline_id, x.source_stage_id) === key(p.id, s.id))) {
          issues.push({ severity: 'error', object: 'lead_stage', sourceObject: null, sourceId: s.id, field: p.id, code: 'api.import.faze_nemapovana' })
        }
      }
    }
  }
  return issues
}

const stagesWhere = (c: SourceCatalog, test: (s: SourceCatalog['dealPipelines'][number]['stages'][number]) => boolean) => new Set(c.dealPipelines.flatMap((p) => p.stages.filter(test).map((s) => key(p.id, s.id))))

// Pracovník běhů importu (zadání C6, N-f). Úloha s vlastními transakcemi pod lease, takže běh zpracovává jeden pod.
// Každá stránka zdroje je jedna krátká transakce s kurzorem, po pádu podu převezme běh jiný pod od uloženého kurzoru
// a původ záznamů zaručí, že nic nezdvojí. Zkušební běh dělá stejné zápisy jako ostrý a stránku vrátí zpět.
// Průchod skončí po timeBudgetSeconds nebo při řízeném ukončení podu, běh pokračuje v dalším průchodu.
export function importRunnerJob(adapters: Map<string, ImportAdapter>, config: ImportConfig, recordFields: RecordFieldCatalog | null = null): OwnTransactionJob {
  return {
    name: 'import.runner',
    intervalSeconds: 5,
    transactions: 'own',
    // Lease pokryje průchod i nejdelší volání zdroje s opakováními.
    leaseSeconds: config.timeBudgetSeconds + Math.ceil((config.requestTimeoutMs * 8) / 1000) + 120,
    async run(ctx) {
      const run = await ctx.db.selectFrom('import.runs').selectAll().where('status', 'in', ['queued', 'running']).orderBy('created_at').executeTakeFirst()
      if (!run) return 0
      const adapter = adapters.get(run.source)
      if (!adapter) {
        await ctx.transaction((jc) => finish(jc, run, 'failed', { error_code: 'source_disabled' }))
        return 0
      }
      try {
        return await process(ctx, adapter, run, config, recordFields)
      } catch (e) {
        if (ctx.signal.aborted) return 0
        // Limit zdroje nedovolil další volání v rozpočtu průchodu, nebo je nedostupný Redis kvót. Není to chyba běhu,
        // další průchod pokračuje od uloženého kurzoru (ADR-163).
        if (e instanceof OutboundDeferred) return 0
        if (e instanceof SourceError) {
          await ctx.transaction(async (jc) => {
            const current = await jc.tx.selectFrom('import.runs').selectAll().where('id', '=', run.id).forUpdate().executeTakeFirstOrThrow()
            if (current.status !== 'queued' && current.status !== 'running') return
            // Denní limit zdroje i rezerva běhu běh zastaví, další běh pokračuje bez zdvojení (zadání C7.4).
            if (e.code === 'source_daily_limit' || e.code === 'source_api_reserve') return void (await finish(jc, current, 'stopped', { stop_reason: e.code }))
            if (!e.transient || current.failures + 1 >= MAX_FAILURES) return void (await finish(jc, current, 'failed', { error_code: e.code }))
            await jc.tx.updateTable('import.runs').set({ failures: current.failures + 1 }).where('id', '=', run.id).execute()
          })
          return 0
        }
        // Neočekávaná chyba se započítá jako neúspěšný průchod, po limitu běh selže s kódem internal. Chyba jde do logu plánovače.
        await ctx.transaction(async (jc) => {
          const current = await jc.tx.selectFrom('import.runs').selectAll().where('id', '=', run.id).forUpdate().executeTakeFirstOrThrow()
          if (current.status !== 'queued' && current.status !== 'running') return
          if (current.failures + 1 >= MAX_FAILURES) await finish(jc, current, 'failed', { error_code: 'internal' })
          else await jc.tx.updateTable('import.runs').set({ failures: current.failures + 1 }).where('id', '=', run.id).execute()
        })
        throw e
      }
    },
  }
}

async function process(ctx: OwnTransactionContext, adapter: ImportAdapter, initial: RunRow, config: ImportConfig, recordFields: RecordFieldCatalog | null): Promise<number> {
  const deadline = Date.now() + config.timeBudgetSeconds * 1000
  const scope = initial.scope as RunScope
  const mapping = withDefaults(initial.mapping as Partial<MappingDocument>, initial.source)
  // Katalog se čte při každém průchodu, aby fáze přidaná ve zdroji během běhu nezůstala nepoznaná.
  const catalog = await adapter.catalog(ctx.signal, { pool: 'bulk', deadline })
  let run = initial
  if (run.status === 'queued') {
    const issues = await ctx.transaction((jc) => preflight(jc.tx, run, scope, mapping, catalog))
    run = await ctx.transaction(async (jc) => {
      const current = await jc.tx.selectFrom('import.runs').selectAll().where('id', '=', run.id).forUpdate().executeTakeFirstOrThrow()
      if (current.status !== 'queued') return current
      const dry = current.dry_run_id ? await jc.tx.selectFrom('import.runs').select('source_account_id').where('id', '=', current.dry_run_id).executeTakeFirst() : null
      if (dry && dry.source_account_id !== catalog.accountId) return finish(jc, current, 'failed', { error_code: 'source_account_changed' })
      await writeIssues(jc.tx, current.id, issues)
      if (issues.length && current.mode === 'live') {
        await jc.tx.updateTable('import.runs').set({ source_account_id: catalog.accountId }).where('id', '=', current.id).execute()
        return finish(jc, { ...current, source_account_id: catalog.accountId }, 'stopped', { stop_reason: 'unmapped_stage', issues: issues.length })
      }
      await jc.audit('import.run_started', 'import_run', current.id, [], current.mode)
      return jc.tx
        .updateTable('import.runs')
        .set({ status: 'running', started_at: new Date(), source_account_id: catalog.accountId, current_object: scope.objects[0]!, cursor: null, issue_count: current.issue_count + issues.length, version: current.version + 1 })
        .where('id', '=', current.id)
        .returningAll()
        .executeTakeFirstOrThrow()
    })
    if (run.status !== 'running') return 0
  }
  const system = `${run.source}:${run.source_account_id}`
  const pageCatalog = { closedStages: stagesWhere(catalog, (s) => s.closed === true), wonStages: stagesWhere(catalog, (s) => s.won === true), currency: catalog.currency }
  // Pipeline cílových fází z mapování. Fáze, která mezitím zanikla, nemá pipeline a zápis obchodu ji odmítne s problémem.
  const stagePipelines = await ctx.transaction(async (jc) => new Map([...(await stageTargets(jc.tx, mapping.deal_stages.map((m) => m.stage_id)))].map(([id, t]) => [id, t.pipelineId])))
  let processed = 0
  while (Date.now() < deadline && !ctx.signal.aborted) {
    const object = run.current_object as ImportObject
    let page: SourcePage
    try {
      page = await adapter.readPage(object, run.cursor, { signal: ctx.signal, icoProperty: mapping.ico_property, activitiesSince: scope.activities_since, minRemainingApiRequests: scope.min_remaining_api_requests ?? null, deadline, customProperties: customProperties(mapping), localeProperties: { contacts: mapping.preferred_locale.contacts?.source_property ?? null, leads: mapping.preferred_locale.leads?.source_property ?? null } })
    } catch (e) {
      // Zapsané stránky průchodu zůstávají, odložené volání jen ukončí průchod (ADR-163).
      if (e instanceof OutboundDeferred) return processed
      throw e
    }
    // Partition pro měsíce aktivit stránky v rozsahu běhu musí existovat dřív, než se do nich zapíše (ADR-140).
    if (object === 'activities') {
      const times = page.records.flatMap((r) => (r.kind === 'activities' && r.occurredAt && r.occurredAt.toISOString().slice(0, 10) >= scope.activities_since ? [r.occurredAt.getTime()] : []))
      if (times.length) await ctx.transaction((jc) => ensureActivityPartitions(jc.tx, new Date(Math.min(...times)), new Date(Math.max(...times))))
    }
    const result = await ctx.transaction((jc) => applyPage(jc, run, scope, mapping, { ...pageCatalog, stagePipelines }, system, adapter.objectNames, object, page, recordFields))
    if (!result) return processed
    run = result.run
    processed += result.records
    if (run.status !== 'running') break
  }
  return processed
}

async function applyPage(
  jc: JobContext,
  initial: RunRow,
  scope: RunScope,
  mapping: MappingDocument,
  catalog: PageContext['catalog'],
  system: string,
  names: ImportAdapter['objectNames'],
  object: ImportObject,
  sourcePage: { records: SourceRecord[]; next: string | null },
  recordFields: RecordFieldCatalog | null,
): Promise<{ run: RunRow; records: number } | null> {
  const tx = jc.tx
  const page = { ...sourcePage, records: await expandConversions(tx, system, sourcePage.records) }
  // Zrušení nebo převzetí běhu jiným průchodem se pozná tady, stránka se pak nezapíše.
  const run = await tx.selectFrom('import.runs').selectAll().where('id', '=', initial.id).forUpdate().executeTakeFirstOrThrow()
  if (run.status !== 'running' || run.current_object !== object || run.cursor !== initial.cursor) return null
  const dry = run.mode === 'dry_run'
  const counts = run.counts as RunCounts
  const objectCounts: ObjectCounts = { ...counts[object] }
  const ctx: PageContext = {
    tx,
    // Všechny záznamy běhu patří do výchozího právního subjektu. Volba subjektu pro běh přibude s G1 (ADR-176).
    w: { tx, policies: jc.policies, actorId: run.created_by, correlationId: jc.correlationId, runId: run.id, legalEntityId: await defaultLegalEntityId(tx) },
    run,
    scope,
    mapping,
    catalog,
    system,
    names,
    resolved: await resolve(tx, run, system, names, page.records),
    counts: objectCounts,
    issues: [],
    conversions: [],
    dry,
    custom: await customPlan(tx, mapping),
    verified: new Set(),
    rules: { catalog: recordFields, sets: new Map(), today: await jc.policies.today(), counts: new Map() },
  }
  const created: SourceRecord[] = []
  await sql`SAVEPOINT import_page`.execute(tx)
  try {
    for (const r of page.records) {
      objectCounts.read++
      await sql`SAVEPOINT import_record`.execute(tx)
      let outcome: Outcome
      try {
        outcome = await processRecord(ctx, r)
        await sql`RELEASE SAVEPOINT import_record`.execute(tx)
      } catch (e) {
        await sql`ROLLBACK TO SAVEPOINT import_record`.execute(tx)
        if (e instanceof StopRun || !problemIssues(ctx, r, e)) throw e
        outcome = 'failed'
      }
      objectCounts[outcome]++
      if (outcome === 'created') created.push(r)
    }
  } catch (e) {
    if (!(e instanceof StopRun)) throw e
    // Nemapovaná fáze nebo vlastník v ostrém běhu: stránka se vrátí, zapsané stránky zůstanou a běh se zastaví (ADR-143).
    await sql`ROLLBACK TO SAVEPOINT import_page`.execute(tx)
    await writeIssues(tx, run.id, [e.stop.issue])
    return { run: await finish(jc, run, 'stopped', { stop_reason: e.stop.reason, issues: 1 }), records: 0 }
  }
  if (dry) {
    // Zkušební běh stránku vrátí zpět, zůstanou jen počty, problémy a záznamy, které by vznikly, pro vazby dalších stránek.
    await sql`ROLLBACK TO SAVEPOINT import_page`.execute(tx)
    for (let i = 0; i < created.length; i += 500) {
      await tx
        .insertInto('import.run_planned')
        .values(created.slice(i, i + 500).map((r) => ({ run_id: run.id, source_object: r.object, source_id: r.id })))
        .onConflict((oc) => oc.columns(['run_id', 'source_object', 'source_id']).doNothing())
        .execute()
    }
  } else await sql`RELEASE SAVEPOINT import_page`.execute(tx)
  await writeConversions(tx, system, ctx.conversions)
  await writeIssues(tx, run.id, ctx.issues)
  const ruleViolations = mergeViolations(run.rule_violations as StoredViolation[], ctx.rules.counts)
  const nextCounts = { ...counts, [object]: objectCounts }
  let nextObject: ImportObject | null = object
  let cursor = page.next
  if (cursor === null) {
    const i = scope.objects.indexOf(object)
    nextObject = scope.objects[i + 1] ?? null
  }
  if (ctx.rules.counts.size) await tx.updateTable('import.runs').set({ rule_violations: JSON.stringify(ruleViolations) }).where('id', '=', run.id).execute()
  if (nextObject === null) return { run: await finish(jc, { ...run, rule_violations: ruleViolations }, 'completed', { counts: nextCounts, issues: ctx.issues.length }), records: page.records.length }
  const updated = await tx
    .updateTable('import.runs')
    .set({ counts: JSON.stringify(nextCounts), current_object: nextObject, cursor, issue_count: run.issue_count + ctx.issues.length, failures: 0, version: run.version + 1 })
    .where('id', '=', run.id)
    .returningAll()
    .executeTakeFirstOrThrow()
  return { run: updated, records: page.records.length }
}
