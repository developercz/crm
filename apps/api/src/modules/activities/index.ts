import { randomUUID } from 'node:crypto'
import { sql, type Selectable } from 'kysely'
import { refById, type Gauge, type ModuleDefinition, type PortResolver, type ReplayRef, type RequestContext } from '../../platform/modules.js'
import type { Database, Db, Tx } from '../../platform/db.js'
import type { Actor, EventWriter } from '../../platform/events.js'
import type { Job } from '../../platform/scheduler.js'
import { msg, ProblemError, problems } from '../../platform/problem.js'
import { cursorTime, decodeCursor, encodeCursor, timeText } from '../../platform/http.js'
import { writeAudit } from '../../platform/audit.js'
import { originColumns, originOf, type RecordOrigin } from '../../platform/origin.js'
import { accountForWrite, accountState, contactForWrite, contactState } from '../core/index.js'
import { dealInfo } from '../deals/index.js'
import { leadForWrite, leadInfo } from '../leads/index.js'
import { activityAttachmentCountsPort, allActivityPorts } from './ports.js'
import { activityReport, hiddenMailActorsOf } from './report.js'
import type { LookupLabel, ReportLookup } from '../../platform/reports.js'

type Row = Selectable<Database['activities.activities']>
type Links = { account_id?: string | null; contact_id?: string | null; deal_id?: string | null; lead_id?: string | null }
const LINKS = ['account_id', 'contact_id', 'deal_id', 'lead_id'] as const

function toActivity(a: Row) {
  return {
    id: a.id,
    kind: a.kind,
    occurred_at: new Date(a.occurred_at).toISOString(),
    ...(a.subject !== null ? { subject: a.subject } : {}),
    ...(a.body_snippet !== null ? { body_snippet: a.body_snippet } : {}),
    account_id: a.account_id,
    contact_id: a.contact_id,
    deal_id: a.deal_id,
    lead_id: a.lead_id,
    actor_id: a.actor_id,
    source_system: a.source_system,
    duration_seconds: a.duration_seconds,
    direction: a.direction ?? null,
    origin: originOf(a),
  }
}

type LinkState = { exists: boolean; ownerId: string | null; locked: boolean; anonymized: boolean; mergedIntoId: string | null }

// S write se firma, kontakt a lead čtou portem vlastníka se sdíleným zámkem řádku do konce transakce zápisu (ADR-170, ADR-172).
async function linkState(db: Db | Tx, key: (typeof LINKS)[number], id: string, write = false): Promise<LinkState> {
  if (key === 'account_id') {
    const a = write ? await accountForWrite(db as Tx, id) : await accountState(db, id)
    return { exists: a.exists, ownerId: a.ownerId, locked: false, anonymized: false, mergedIntoId: a.mergedIntoId }
  }
  if (key === 'contact_id') {
    const c = write ? await contactForWrite(db as Tx, id) : await contactState(db, id)
    return { exists: c.exists, ownerId: c.ownerId, locked: c.locked, anonymized: c.anonymized, mergedIntoId: c.mergedIntoId }
  }
  if (key === 'deal_id') {
    const d = await dealInfo(db, id)
    return { exists: !!d, ownerId: d?.ownerId ?? null, locked: false, anonymized: false, mergedIntoId: null }
  }
  const l = write ? await leadForWrite(db as Tx, id) : await leadInfo(db, id)
  return { exists: !!l, ownerId: l?.ownerId ?? null, locked: !!l?.locked, anonymized: !!l?.anonymized, mergedIntoId: l?.mergedIntoId ?? null }
}

// Autoři, jejichž e-maily přihlášený nevidí: podřízení z týmů s vypnutým náhledem metadat (ADR-42).
async function hiddenMailActors(ctx: RequestContext): Promise<string[]> {
  return hiddenMailActorsOf(ctx.db, ctx.principal.id, await ctx.policies.today())
}

// Aktivita pro opakování createActivity (ADR-142). Kontrakt nemá čtení jedné aktivity, proto rozsah hlídá modul:
// aktivita je vidět, když je její autor v rozsahu dat uživatele a e-mail nepatří autorovi se skrytými metadaty,
// stejně jako u getEmailBody a seznamu bez filtru.
async function readActivity(ctx: RequestContext, ref: ReplayRef, ports: PortResolver) {
  const a = await ctx.db.selectFrom('activities.activities').selectAll().where('id', '=', ref.resourceId!).executeTakeFirst()
  const owners = await ownersOf(ctx)
  if (!a || (owners !== null && !owners.includes(a.actor_id))) throw problems.notFound()
  if (a.kind === 'email' && (await hiddenMailActors(ctx)).includes(a.actor_id)) throw problems.notFound()
  return { status: 200, body: (await withAttachmentCounts(ctx, ports, [a]))[0] }
}

async function ownersOf(ctx: RequestContext) {
  return ctx.visibleOwners()
}

// Měsíční partition aktivit (ADR-140, ADR-145). Úloha založí partition pro aktuální a tři následující měsíce v UTC
// a pro každý měsíc, který má řádky ve výchozí partition (ruční zápis do vzdálené minulosti nebo budoucnosti).
// DDL dělá funkce ensure_partitions s právy vlastníka schématu, role API schéma měnit nesmí (ADR-131).
// Plánovač ji spustí jen v jedné replice pod advisory zámkem. Vrací počet založených partition, neaudituje se.
// Partition pro měsíce od from do to včetně v UTC. Import ji volá před dávkou aktivit z minulosti (ADR-140, ADR-143),
// aby starší aktivity nešly do výchozí partition. Funkce sama drží advisory zámek proti souběžnému zakládání.
export async function ensureActivityPartitions(tx: Tx, from: Date, to: Date): Promise<number> {
  const month = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-01`
  return (await sql<{ n: number }>`SELECT activities.ensure_partitions(${month(from)}::date, ${month(to)}::date) AS n`.execute(tx)).rows[0]!.n
}

export const partitionsJob: Job = {
  name: 'activities.partitions',
  intervalSeconds: 3600,
  async run({ tx }) {
    const ensure = async (first: string, last: string) =>
      (await sql<{ n: number }>`SELECT activities.ensure_partitions(${first}::date, ${last}::date) AS n`.execute(tx)).rows[0]!.n
    const window = await sql<{ first: string; last: string }>`
      SELECT to_char(date_trunc('month', now() AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS first,
             to_char(date_trunc('month', now() AT TIME ZONE 'UTC') + interval '3 months', 'YYYY-MM-DD') AS last`.execute(tx)
    let created = await ensure(window.rows[0]!.first, window.rows[0]!.last)
    const stray = await sql<{ m: string }>`
      SELECT DISTINCT to_char(date_trunc('month', occurred_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS m FROM activities.activities_default ORDER BY 1`.execute(tx)
    for (const { m } of stray.rows) created += await ensure(m, m)
    return created
  },
}

// Ukazatele stavu partition bez osobních údajů a bez štítků. Alert hlídá hodnotu větší než nula (ADR-145).
const partitionStatus = (db: Db) => sql<{ missing: number; default_rows: number }>`SELECT missing, default_rows FROM activities.partition_status()`.execute(db).then((r) => r.rows[0]!)
export const partitionGauges: Gauge[] = [
  {
    name: 'crm_activities_partitions_missing',
    help: 'Chybějící měsíční partition aktivit v okně aktuálního a tří následujících měsíců',
    read: async (db) => (await partitionStatus(db)).missing,
  },
  {
    name: 'crm_activities_default_partition_rows',
    help: 'Řádky ve výchozí partition aktivit, shora omezené',
    read: async (db) => (await partitionStatus(db)).default_rows,
  },
]

// Počty příloh aktivit z volitelného portu, jen se zapnutým modulem příloh (ADR-137, ADR-155). Bez něj počet chybí.
async function withAttachmentCounts(ctx: RequestContext, ports: PortResolver, rows: Row[]) {
  if (!rows.length || !(await ctx.features.moduleEnabled(ports.implementer(activityAttachmentCountsPort)))) return rows.map(toActivity)
  const counts = await ports.get(activityAttachmentCountsPort)(ctx.db, rows.map((a) => a.id))
  return rows.map((a) => ({ ...toActivity(a), attachment_count: counts.get(a.id) ?? 0 }))
}

// Rozsah dat aktivity pro doručení webhooku activity.created (ADR-219, ADR-236): autor aktivity v rozsahu dat klienta,
// stejně jako seznam aktivit bez filtru. Popisek nenese předmět ani úryvek a do reportů ani vlastních polí se nepřidává.
const activityScopeLookup: ReportLookup = {
  kind: 'activity',
  permission: 'crm:activities:read',
  async labels(db, ids, owners) {
    if (!ids.length) return new Map()
    const rows = await db.selectFrom('activities.activities').select(['id', 'actor_id']).where('id', 'in', ids).execute()
    return new Map(rows.map((r): [string, LookupLabel] => [r.id, owners !== null && !owners.includes(r.actor_id) ? { label: null, restricted: true } : { label: null }]))
  },
}

export function createActivitiesModule(ports: PortResolver): ModuleDefinition {
  return {
  id: 'activities',
  category: 'domain',
  dependsOn: ['platform', 'org', 'settings', 'core', 'deals', 'leads'],
  migrations: 'activities',
  ports: allActivityPorts,
  reportSources: [activityReport],
  webhookLookups: [activityScopeLookup],
  // Dohledává subjekt podle údajů, proto dřívější fáze výmazu než vlastník subjektu (ADR-67).
  personalData: true,
  erasurePhase: 2,
  // Klasifikace sloupců pro anonymizaci kopie databáze v sandboxu (ADR-213).
  anonymization: {
    personal: {
      'activities.activities.body_snippet': 'text',
      'activities.activities.external_id': 'opaque',
      'activities.activities.subject': 'text',
      'activities.connector_keys.external_id': 'opaque',
    },
    safe: [
      'activities.activities.direction',
      'activities.activities.kind',
      'activities.activities.origin_id',
      'activities.activities.origin_object',
      'activities.activities.origin_system',
      'activities.activities.source_system',
      'activities.connector_keys.source_system',
      'activities.origin_keys.origin_id',
      'activities.origin_keys.origin_object',
      'activities.origin_keys.origin_system',
    ],
  },
  // Předmět a úryvek aktivit zahrnutého kontaktu nebo leadu (ADR-27, ADR-59). Záznam aktivity zůstává kvůli průběhu obchodu.
  // Změna jde přímo podle odkazů, takže projde partitionované indexy odkazů a nehledá každé id ve všech partition (ADR-140).
  // Klíče konektorů se nemění, nesou jen zdroj, externí id, id a čas a brání opětovnému založení zprávy (ADR-98).
  async erase(tx, scope) {
    const { contactIds, leadIds } = scope
    if (!contactIds.length && !leadIds.length) return { activities: 0 }
    const r = await tx
      .updateTable('activities.activities')
      .set({ subject: null, body_snippet: null })
      .where((eb) => eb.or([...(contactIds.length ? [eb('contact_id', 'in', contactIds)] : []), ...(leadIds.length ? [eb('lead_id', 'in', leadIds)] : [])]))
      .where((eb) => eb.or([eb('subject', 'is not', null), eb('body_snippet', 'is not', null)]))
      .executeTakeFirst()
    return { activities: Number(r.numUpdatedRows) }
  },
  jobs: [partitionsJob],
  gauges: partitionGauges,
  async mergeParticipant(ctx, entity, mergedId, survivorId) {
    const column = `${entity}_id` as 'account_id' | 'contact_id' | 'lead_id'
    await (ctx.db as Tx).updateTable('activities.activities').set({ [column]: survivorId }).where(column, '=', mergedId).execute()
  },
  replays: { createActivity: { ref: refById, read: (ctx, ref) => readActivity(ctx, ref, ports) } },
  operations: {
    // Jedna aktivita, například po doručení události activity.created integraci (ADR-236). Rozsah stejný jako u opakování zápisu.
    async getActivity(ctx) {
      return readActivity(ctx, { resourceId: ctx.params.id, resultIds: null }, ports)
    },

    // S filtrem záznamu vrací jeho průběh, pokud je záznam v rozsahu dat. Bez filtru aktivity autorů v rozsahu (ADR-28).
    async listActivities(ctx) {
      const limit: number = ctx.query.limit
      const cursor = decodeCursor(ctx.query.cursor)
      let q = ctx.db.selectFrom('activities.activities').selectAll().select(timeText('occurred_at'))
      const owners = await ownersOf(ctx)
      const filters = LINKS.filter((k) => ctx.query[k])
      for (const k of filters) {
        const state = await linkState(ctx.db, k, ctx.query[k])
        const inScope = state.exists && (owners === null || state.ownerId === null || owners.includes(state.ownerId))
        if (!inScope) return { status: 200, body: { items: [], next_cursor: null } }
        q = q.where(k, '=', ctx.query[k])
      }
      if (!filters.length && owners) q = q.where('actor_id', 'in', owners)
      const hidden = await hiddenMailActors(ctx)
      if (hidden.length) q = q.where((eb) => eb.not(eb.and([eb('kind', '=', 'email'), eb('actor_id', 'in', hidden)])))
      if (cursor) {
        const t = cursorTime(cursor.t)
        q = q.where((eb) => eb.or([eb('occurred_at', '<', t), eb.and([eb('occurred_at', '=', t), eb('id', '<', cursor.id)])]))
      }
      const rows = await q.orderBy('occurred_at', 'desc').orderBy('id', 'desc').limit(limit + 1).execute()
      const page = rows.slice(0, limit)
      const last = page.at(-1)
      const items = await withAttachmentCounts(ctx, ports, page)
      return { status: 200, body: { items, next_cursor: rows.length > limit && last ? encodeCursor({ t: last.cursor_t, id: last.id }) : null } }
    },

    async createActivity(ctx) {
      const b = ctx.body as Links & { kind: string; occurred_at: string; subject?: string; body_snippet?: string; direction?: 'inbound' | 'outbound' }
      // Poznámka nemá směr komunikace (ADR-236).
      if (b.direction && b.kind === 'note') throw problems.validation([{ field: 'direction', message: msg('api.activities.poznamka_nema_smer') }])
      const present = LINKS.filter((k) => b[k])
      if (!present.length) throw problems.validation([{ field: 'account_id', message: msg('api.activities.aktivita_musi_patrit_aspon') }])
      const owners = await ownersOf(ctx)
      for (const k of present) {
        const state = await linkState(ctx.db, k, b[k]!, true)
        if (!state.exists || (owners !== null && state.ownerId !== null && !owners.includes(state.ownerId))) {
          throw problems.validation([{ field: k, message: msg('api.activities.zaznam_neexistuje') }])
        }
        // Na zamčený, anonymizovaný ani sloučený záznam nevznikají nová data (ADR-89, ADR-98, ADR-170, ADR-172).
        if (state.anonymized) throw problems.subjectAnonymized(msg('api.activities.navazany_zaznam_je_anonymizovany'))
        if (state.locked) throw new ProblemError(409, 'conflict', msg('api.activities.navazany_zaznam_je_zamceny'))
        if (state.mergedIntoId) throw problems.conflict(msg('api.activities.navazany_zaznam_je_slouceny'))
      }
      const id = randomUUID()
      const row = await (ctx.db as Tx)
        .insertInto('activities.activities')
        .values({
          id,
          kind: b.kind,
          occurred_at: new Date(b.occurred_at),
          subject: b.subject ?? null,
          body_snippet: b.body_snippet ?? null,
          account_id: b.account_id ?? null,
          contact_id: b.contact_id ?? null,
          deal_id: b.deal_id ?? null,
          lead_id: b.lead_id ?? null,
          actor_id: ctx.principal.id,
          source_system: 'crm',
          external_id: null,
          duration_seconds: null,
          direction: b.direction ?? null,
        })
        .returningAll()
        .executeTakeFirstOrThrow()
      // Událost nese jen identifikátory, předmět ani úryvek ne (ADR-61).
      await ctx.events.write(ctx.db as Tx, {
        type: 'activity.created',
        aggregateType: 'activity',
        aggregateId: id,
        aggregateVersion: 1,
        actor: { type: 'user', id: ctx.principal.id },
        correlationId: ctx.correlationId,
        data: { activity_id: id, kind: row.kind, direction: row.direction ?? null, source_system: 'crm', occurred_at: new Date(row.occurred_at).toISOString(), account_id: row.account_id, contact_id: row.contact_id, deal_id: row.deal_id, lead_id: row.lead_id },
      })
      await writeAudit(ctx.db, { actorType: 'user', actorId: ctx.principal.id, action: 'activity.created', entityType: 'activity', entityId: id, changedFields: Object.keys(b), correlationId: ctx.correlationId })
      return { status: 201, body: (await withAttachmentCounts(ctx, ports, [row]))[0] }
    },

    // Plné tělo e-mailu se čte ze zdrojové schránky přes konektor a nikdy se neukládá (ADR-27).
    // Každý pokus se audituje, i odmítnutý. Odmítnutí bez oprávnění crm:mail:body audituje platforma podle x-audit-denied (ADR-149).
    // Konektor M365 zatím není nasazený, proto 503.
    async getEmailBody(ctx) {
      const a = await ctx.db.selectFrom('activities.activities').selectAll().where('id', '=', ctx.params.id).executeTakeFirst()
      const owners = await ownersOf(ctx)
      const visible = !!a && (owners === null || owners.includes(a.actor_id)) && !(await hiddenMailActors(ctx)).includes(a.actor_id)
      const audit = (outcome: 'success' | 'denied' | 'failed', db: Db | Tx = ctx.db) =>
        writeAudit(db, { actorType: 'user', actorId: ctx.principal.id, action: 'mail.body_read', outcome, entityType: 'activity', entityId: ctx.params.id, changedFields: [], correlationId: ctx.correlationId })
      if (!a || !visible || a.kind !== 'email') {
        await audit('denied')
        throw problems.notFound()
      }
      // Denní strop zobrazení na uživatele (ADR-27, ADR-163). Čítač a záznam přístupu jsou v jedné transakci, takže
      // selhání zápisu přístupu čítač nezvýší. Strop platí už pro náhradu bez konektoru M365, počítá se každý pokus
      // o načtení dostupné zprávy. Konektor B4 načte tělo v téže transakci a jeho selhání čítač vrátí.
      const limit = await ctx.policies.get<number>('mail_body_daily_limit_per_user')
      const outcome = await (ctx.db as Db).transaction().execute(async (tx) => {
        const r = await ctx.dailyQuota.consume(tx, { key: 'in:getEmailBody', subject: ctx.principal.id, limit })
        if (r.allowed) await audit('failed', tx)
        return r
      })
      if (!outcome.allowed) await ctx.dailyQuota.reject(outcome, { actorId: ctx.principal.id, operationId: ctx.op.operationId, correlationId: ctx.correlationId })
      throw new ProblemError(503, 'connector-unavailable', msg('api.activities.konektor_m365_neni_nasazeny'))
    },
  },
  }
}

// Veřejné API aktivit pro přílohy (ADR-35).
// Aktivita je zamčená, když je zamčený její kontakt nebo lead. Na zamčený záznam nevznikají navázaná data (ADR-89, ADR-129).
// Aktivitu vidí uživatel, který vidí jejího autora nebo některý navázaný záznam, stejně jako v průběhu záznamu (ADR-28).
// linkOwnerIds jsou vlastníci existujících navázaných záznamů, null u záznamu bez vlastníka.
// anonymized znamená, že je anonymizovaný kontakt nebo lead aktivity. Na takovou aktivitu se nic nepřipojí (ADR-170).
export type ActivityInfo = { actorId: string; linkOwnerIds: (string | null)[]; locked: boolean; anonymized: boolean }
export async function activityInfo(db: Db | Tx, id: string): Promise<ActivityInfo | null> {
  return readActivityInfo(db, id, false)
}

// Aktivita pro zápis navázaných dat, například přílohy (ADR-170). Kontakt a lead aktivity drží sdílený zámek řádku
// do konce transakce zápisu, postupně v pořadí LINKS, stejně jako založení aktivity.
export async function activityForWrite(tx: Tx, id: string): Promise<ActivityInfo | null> {
  return readActivityInfo(tx, id, true)
}

async function readActivityInfo(db: Db | Tx, id: string, write: boolean): Promise<ActivityInfo | null> {
  const a = await db.selectFrom('activities.activities').select(['actor_id', 'account_id', 'contact_id', 'deal_id', 'lead_id']).where('id', '=', id).executeTakeFirst()
  if (!a) return null
  const states: LinkState[] = []
  for (const k of LINKS.filter((k) => a[k])) states.push(await linkState(db, k, a[k]!, write))
  return { actorId: a.actor_id, linkOwnerIds: states.filter((s) => s.exists).map((s) => s.ownerId), locked: states.some((s) => s.locked), anonymized: states.some((s) => s.anonymized) }
}

// Aktivity navázané na zahrnuté kontakty a leady. Přílohy podle nich anonymizují přílohy aktivit (ADR-59).
export async function activityIdsFor(db: Db | Tx, contactIds: string[], leadIds: string[]): Promise<string[]> {
  if (!contactIds.length && !leadIds.length) return []
  const rows = await db
    .selectFrom('activities.activities')
    .select('id')
    .where((eb) => eb.or([...(contactIds.length ? [eb('contact_id', 'in', contactIds)] : []), ...(leadIds.length ? [eb('lead_id', 'in', leadIds)] : [])]))
    .execute()
  return rows.map((r) => r.id)
}

// Aktivita ze zdroje (konektory e-mailu, telefonie, e-shopu a import, ADR-143). Jediné místo zápisu aktivity s external_id,
// aby se klíče konektorů a aktivity nerozešly (ADR-140). Běží v transakci volajícího: nejdřív klíč s pravidlem
// „při konfliktu nic“, a jen když klíč vznikl, aktivita a událost. Souběžné doručení téže zprávy čeká na unikátním
// klíči, dokud první transakce neskončí, a pak dostane duplicitu s id první aktivity.
// Na zamčený ani anonymizovaný kontakt nebo lead nic nevznikne (ADR-89, ADR-98, ADR-170), co s daty udělá, rozhodne volající.
// Import podle ADR-143 událost na záznam nepublikuje, proto events smí být null.
export type SourceActivityFields = {
  kind: 'call' | 'email' | 'meeting' | 'note' | 'order_status'
  occurredAt: Date
  subject?: string | null
  bodySnippet?: string | null
  accountId?: string | null
  contactId?: string | null
  dealId?: string | null
  leadId?: string | null
  actorId: string
  durationSeconds?: number | null
  // Směr komunikace, pokud ho zdroj zná, například příchozí e-mail ze schránky (ADR-236).
  direction?: 'inbound' | 'outbound' | null
}
// Klíč aktivity: konektor se zdrojem a externím id, nebo původ z importu (ADR-143). Importovaná aktivita má source_system crm
// a původ v origin, klíč původu drží tabulka origin_keys stejně jako connector_keys u konektorů (ADR-140).
export type SourceActivityInput = SourceActivityFields &
  ({ sourceSystem: 'mail_m365' | 'mail_gmail' | 'telephony' | 'eshop'; externalId: string; origin?: never } | { origin: RecordOrigin; sourceSystem?: never; externalId?: never })
export type SourceActivityResult = { result: 'created' | 'duplicate'; id: string } | { result: 'locked' }

// Přeživší záznam podle řetězu merged_into_id, každý krok se sdíleným zámkem řádku. Řetěz má nejvýš deset kroků,
// stejně jako vyhledání podle původu v jádru a leadech.
type MergeableState = { locked: boolean; anonymized: boolean; mergedIntoId: string | null }
async function survivor<T extends MergeableState>(id: string, read: (id: string) => Promise<T | null>): Promise<{ id: string; state: Partial<MergeableState> }> {
  let current = id
  let state = await read(current)
  for (let hops = 0; state?.mergedIntoId && hops < 10; hops++) {
    current = state.mergedIntoId
    state = await read(current)
  }
  return { id: current, state: state ?? {} }
}

export async function recordSourceActivity(
  tx: Tx,
  input: SourceActivityInput,
  opts: { events: EventWriter | null; actor: Actor; correlationId: string; importRunId?: string },
): Promise<SourceActivityResult> {
  // Data ze zdroje patří k živému záznamu. Firma, kontakt nebo lead sloučený mezi vyhledáním podle původu a zápisem
  // se dohledá na přeživší, stejně jako vyhledání podle původu v importu (ADR-143, ADR-172).
  const account = input.accountId ? await survivor(input.accountId, (id) => accountForWrite(tx, id)) : null
  const contact = input.contactId ? await survivor(input.contactId, (id) => contactForWrite(tx, id)) : null
  const lead = input.leadId ? await survivor(input.leadId, (id) => leadForWrite(tx, id)) : null
  // Zamčený i anonymizovaný subjekt vrací locked, import ho počítá jako nepřevedený záznam (ADR-98, ADR-170).
  if (contact?.state.locked || contact?.state.anonymized || lead?.state.locked || lead?.state.anonymized) return { result: 'locked' }
  const id = randomUUID()
  const existingId = input.origin ? await claimOriginKey(tx, input.origin, id, input.occurredAt) : await claimConnectorKey(tx, input.sourceSystem, input.externalId, id, input.occurredAt)
  if (existingId) return { result: 'duplicate', id: existingId }
  const row = await tx
    .insertInto('activities.activities')
    .values({
      id,
      kind: input.kind,
      occurred_at: input.occurredAt,
      subject: input.subject ?? null,
      body_snippet: input.bodySnippet ?? null,
      account_id: account?.id ?? null,
      contact_id: contact?.id ?? null,
      deal_id: input.dealId ?? null,
      lead_id: lead?.id ?? null,
      actor_id: input.actorId,
      source_system: input.sourceSystem ?? 'crm',
      external_id: input.externalId ?? null,
      duration_seconds: input.durationSeconds ?? null,
      direction: input.direction ?? null,
      ...(input.origin ? originColumns(input.origin) : {}),
    })
    .returningAll()
    .executeTakeFirstOrThrow()
  // Aktivita z importu se audituje s odkazem na běh, bez předmětu a úryvku (ADR-143).
  if (opts.importRunId) {
    await writeAudit(tx, { actorType: opts.actor.type === 'user' ? 'user' : 'system', actorId: opts.actor.id, action: 'activity.imported', entityType: 'activity', entityId: id, changedFields: [], reason: `import_run:${opts.importRunId}`, correlationId: opts.correlationId })
  }
  if (opts.events) {
    await opts.events.write(tx, {
      type: 'activity.created',
      aggregateType: 'activity',
      aggregateId: id,
      aggregateVersion: 1,
      actor: opts.actor,
      correlationId: opts.correlationId,
      data: { activity_id: id, kind: row.kind, direction: row.direction ?? null, source_system: row.source_system, occurred_at: new Date(row.occurred_at).toISOString(), account_id: row.account_id, contact_id: row.contact_id, deal_id: row.deal_id, lead_id: row.lead_id },
    })
  }
  return { result: 'created', id }
}

// Klíč konektoru s pravidlem „při konfliktu nic“. Vrací id existující aktivity, nebo null, když klíč vznikl.
async function claimConnectorKey(tx: Tx, sourceSystem: string, externalId: string, activityId: string, occurredAt: Date): Promise<string | null> {
  const key = await tx
    .insertInto('activities.connector_keys')
    .values({ source_system: sourceSystem, external_id: externalId, activity_id: activityId, occurred_at: occurredAt })
    .onConflict((oc) => oc.columns(['source_system', 'external_id']).doNothing())
    .returning('activity_id')
    .executeTakeFirst()
  if (key) return null
  const existing = await tx.selectFrom('activities.connector_keys').select('activity_id').where('source_system', '=', sourceSystem).where('external_id', '=', externalId).executeTakeFirstOrThrow()
  return existing.activity_id
}

// Klíč původu z importu, stejné chování jako klíč konektoru.
async function claimOriginKey(tx: Tx, origin: RecordOrigin, activityId: string, occurredAt: Date): Promise<string | null> {
  const key = await tx
    .insertInto('activities.origin_keys')
    .values({ origin_system: origin.system, origin_object: origin.object, origin_id: origin.id, activity_id: activityId, occurred_at: occurredAt })
    .onConflict((oc) => oc.columns(['origin_system', 'origin_object', 'origin_id']).doNothing())
    .returning('activity_id')
    .executeTakeFirst()
  if (key) return null
  const existing = await tx.selectFrom('activities.origin_keys').select('activity_id').where('origin_system', '=', origin.system).where('origin_object', '=', origin.object).where('origin_id', '=', origin.id).executeTakeFirstOrThrow()
  return existing.activity_id
}

// Aktivity podle původu ve zdroji, pro započtení už převedených aktivit v opakovaném běhu importu (ADR-143).
export async function activitiesByOrigin(tx: Tx, system: string, object: string, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map()
  const rows = await tx.selectFrom('activities.origin_keys').select(['origin_id', 'activity_id']).where('origin_system', '=', system).where('origin_object', '=', object).where('origin_id', 'in', ids).execute()
  return new Map(rows.map((r) => [r.origin_id, r.activity_id]))
}
