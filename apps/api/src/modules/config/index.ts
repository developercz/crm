import { randomUUID } from 'node:crypto'
import { sql, type Selectable } from 'kysely'
import { replayById, type ModuleDefinition, type RequestContext } from '../../platform/modules.js'
import type { Database, Tx } from '../../platform/db.js'
import type { Job } from '../../platform/scheduler.js'
import { msg, problems, ProblemError, type FieldError, type Msg } from '../../platform/problem.js'
import { cursorTime, decodeCursor, encodeCursor, etag, requireVersion, timeText } from '../../platform/http.js'
import { writeAudit } from '../../platform/audit.js'
import { loadRolePermissions } from '../../platform/permissions.js'
import {
  CONFIG_FORMAT,
  CONFIG_FORMAT_VERSION,
  canonical,
  compareVersions,
  diffValues,
  itemFingerprint,
  sha256,
  type ConfigChange,
  type ConfigItem,
  type ConfigRefResolver,
  type ConfigRefs,
  type ConfigSkip,
  type ConfigPackageDeps,
  type RegisteredConfigKind,
} from '../../platform/config-package.js'

// Balíček konfigurace mezi prostředími (ADR-211). Modul je rozšíření: druhy položek dodávají moduly, které data vlastní,
// přes registr (configKinds), takže modul config žádné cizí schéma nečte a na vlastnících nezávisí.

type ImportRow = Selectable<Database['config.imports']>
type PackageItem = ConfigItem & { kind: string; fingerprint: string }
type ConfigPackage = {
  format: string
  format_version: number
  contract_version: string
  exported_at: string
  source: { environment: string | null }
  modules: string[]
  kinds: string[]
  items: PackageItem[]
  skipped: (ConfigSkip & { kind: string })[]
  fingerprint: string
}

type Action = 'add' | 'change' | 'archive'
export type DiffItem = {
  kind: string
  key: string
  module: string
  label: string
  action: Action | 'unchanged' | 'conflict'
  reason: string
  proposed: Action | null
  resolvable: boolean
  incompatible: string[]
  sensitive: string[]
  changes: ConfigChange[]
  errors: { field: string; message: Msg }[]
}

const APPROVAL_DAYS = 7
const ref = (kind: string, key: string) => `${kind}/${key}`

function refsFor(ctx: RequestContext, resolvers: ConfigRefResolver[]): ConfigRefs {
  const byKind = new Map(resolvers.map((r) => [r.kind, r]))
  return {
    async toKey(kind, id) {
      const r = byKind.get(kind)
      return r ? ((await r.toKeys(ctx.db, [id])).get(id) ?? null) : null
    },
    async toId(kind, key) {
      const r = byKind.get(kind)
      return r ? ((await r.toIds(ctx.db, [key])).get(key) ?? null) : null
    },
  }
}

// Kontext zápisu položek. Oprávnění rolí čte z transakce, aby položka, která závisí na roli změněné dřív v témže balíčku
// (například fronta role v definici podprocesu), viděla nový stav a ne cache podu.
function applyContext(ctx: RequestContext): RequestContext {
  return {
    ...ctx,
    roleHas: async (role, permission) => (await loadRolePermissions(ctx.db, ctx.permissionCatalog)).get(role)?.has(permission) ?? false,
  }
}

function packageItems(items: PackageItem[], order: Map<string, number>, rank: (i: PackageItem) => number = () => 0) {
  return [...items].sort((a, b) => (order.get(a.kind) ?? 0) - (order.get(b.kind) ?? 0) || rank(a) - rank(b) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}

// Chyba zápisu položky jako seznam chyb polí. ProblemError nese klíč textu, jiná chyba je chyba serveru a vyhodí se dál.
function itemErrors(e: unknown): { field: string; message: Msg }[] {
  if (!(e instanceof ProblemError)) throw e
  if (e.errors?.length) return e.errors.map((x) => ({ field: x.field, message: x.message }))
  if (e.status === 403) return [{ field: '(položka)', message: msg('api.config.chybi_opravneni', { permissions: e.missing }) }]
  return [{ field: '(položka)', message: e.detail ?? e.title }]
}

export function createConfigModule(domain: ModuleDefinition[], deps: ConfigPackageDeps | null): ModuleDefinition {
  const kinds: RegisteredConfigKind[] = domain.flatMap((m) => (m.configKinds ?? []).map((k) => ({ ...k, module: m.id }))).sort((a, b) => a.order - b.order)
  const kindOf = new Map(kinds.map((k) => [k.kind, k]))
  const order = new Map(kinds.map((k) => [k.kind, k.order]))
  const resolvers = domain.flatMap((m) => m.configRefs ?? [])
  const rankOf = (i: PackageItem) => kindOf.get(i.kind)?.rank?.(i) ?? 0
  const dupe = kinds.find((k, i) => kinds.findIndex((x) => x.kind === k.kind) !== i)
  if (dupe) throw new Error(`Druh konfigurace ${dupe.kind} registruje víc modulů`)

  async function enabledKinds(ctx: RequestContext) {
    const out: RegisteredConfigKind[] = []
    for (const k of kinds) if (await ctx.features.moduleEnabled(k.module)) out.push(k)
    return out
  }

  // Stav cíle ve tvaru balíčku pro dané druhy. Druh bez oprávnění ke čtení se vynechá celý.
  async function readState(ctx: RequestContext, list: RegisteredConfigKind[]) {
    const refs = refsFor(ctx, resolvers)
    const items: PackageItem[] = []
    const skipped: (ConfigSkip & { kind: string })[] = []
    for (const k of list) {
      try {
        ctx.asOperation(k.readOperation, {})
      } catch (e) {
        if (e instanceof ProblemError && e.status === 403) {
          skipped.push({ kind: k.kind, key: '*', reason: 'forbidden' })
          continue
        }
        throw e
      }
      const r = await k.export(ctx, refs)
      for (const it of r.items) items.push({ kind: k.kind, ...it, fingerprint: itemFingerprint(it) })
      for (const s of r.skipped) skipped.push({ kind: k.kind, ...s })
    }
    return { items: packageItems(items, order), skipped }
  }

  function compatibility(ctx: RequestContext, pkg: ConfigPackage, enabled: Set<string>): FieldError[] {
    const errors: FieldError[] = []
    if (pkg.format !== CONFIG_FORMAT || pkg.format_version !== CONFIG_FORMAT_VERSION) {
      errors.push({ field: 'package.format_version', message: msg('api.config.nepodporovana_verze_formatu', { version: pkg.format_version, supported: CONFIG_FORMAT_VERSION }) })
    }
    if (deps && compareVersions(pkg.contract_version, deps.contractVersion) > 0) {
      errors.push({ field: 'package.contract_version', message: msg('api.config.novejsi_kontrakt', { version: pkg.contract_version, current: deps.contractVersion }) })
    }
    const disabled = pkg.modules.filter((m) => !enabled.has(m))
    if (disabled.length) errors.push({ field: 'package.modules', message: msg('api.config.modul_v_cili_vypnuty', { modules: disabled }) })
    const unknown = [...new Set([...pkg.kinds, ...pkg.items.map((i) => i.kind)])].filter((k) => !kindOf.has(k))
    if (unknown.length) errors.push({ field: 'package.kinds', message: msg('api.config.neznamy_druh', { kinds: unknown }) })
    const notListed = [...new Set(pkg.items.map((i) => i.kind))].filter((k) => !pkg.kinds.includes(k))
    if (notListed.length) errors.push({ field: 'package.kinds', message: msg('api.config.druh_neni_v_seznamu', { kinds: notListed }) })
    const seen = new Set<string>()
    pkg.items.forEach((it, i) => {
      const r = ref(it.kind, it.key)
      if (seen.has(r)) errors.push({ field: `package.items.${i}.key`, message: msg('api.config.duplicitni_polozka', { item: r }) })
      seen.add(r)
      if (it.fingerprint !== itemFingerprint(it)) errors.push({ field: `package.items.${i}.fingerprint`, message: msg('api.config.otisk_nesouhlasi') })
      const k = kindOf.get(it.kind)
      if (k && !pkg.modules.includes(k.module)) errors.push({ field: `package.items.${i}.kind`, message: msg('api.config.modul_neni_v_seznamu', { module: k.module }) })
    })
    if (!errors.length && pkg.fingerprint !== packageFingerprint(pkg.items)) errors.push({ field: 'package.fingerprint', message: msg('api.config.otisk_nesouhlasi') })
    void ctx
    return errors
  }

  const packageFingerprint = (items: PackageItem[]) => sha256(canonical(packageItems(items, order).map((i) => ({ kind: i.kind, key: i.key, fingerprint: i.fingerprint }))))

  // Rozdíl balíčku proti cíli. Konflikt je změna v cíli od posledního importu (otisk v config.item_state), nebo změna,
  // kterou pravidla druhu zakazují. Druh bez archivace nechá položku cíle mimo balíček beze změny.
  async function plan(ctx: RequestContext, pkg: ConfigPackage) {
    const list = pkg.kinds.map((k) => kindOf.get(k)!).sort((a, b) => a.order - b.order)
    const state = await readState(ctx, list)
    const forbidden = new Set(state.skipped.filter((s) => s.reason === 'forbidden').map((s) => s.kind))
    const current = new Map(state.items.map((i) => [ref(i.kind, i.key), i]))
    const baseline = new Map(
      (await ctx.db.selectFrom('config.item_state').select(['kind', 'key', 'fingerprint']).where('kind', 'in', pkg.kinds).execute()).map((r) => [ref(r.kind, r.key), r.fingerprint]),
    )
    const items: DiffItem[] = []
    const base = (k: RegisteredConfigKind, key: string, label: string) => ({ kind: k.kind, key, module: k.module, label, proposed: null, resolvable: false, incompatible: [], sensitive: [], changes: [], errors: [] })
    const inPackage = new Set<string>()
    for (const p of packageItems(pkg.items, order, rankOf)) {
      const k = kindOf.get(p.kind)!
      const r = ref(p.kind, p.key)
      inPackage.add(r)
      const t = current.get(r) ?? null
      const d: DiffItem = { ...base(k, p.key, k.label(p)), action: 'unchanged', reason: 'same' }
      if (forbidden.has(p.kind)) {
        items.push({ ...d, action: 'conflict', reason: 'forbidden', errors: [{ field: '(položka)', message: msg('api.config.chybi_opravneni', { permissions: [] }) }] })
        continue
      }
      let wanted: Action | null = null
      if (!t) {
        if (p.status === 'active') wanted = 'add'
        else d.reason = 'archived_not_present'
      } else if (t.fingerprint !== p.fingerprint) {
        wanted = p.status === 'archived' && t.status === 'active' && canonical(t.data) === canonical(p.data) ? 'archive' : 'change'
      }
      if (wanted) {
        d.changes = diffValues(t ? { status: t.status, ...t.data } : null, { status: p.status, ...p.data })
        d.sensitive = k.sensitive?.(ctx, t, p) ?? []
        const incompatible = t ? (k.incompatible?.(t, p) ?? []) : []
        const touched = t && baseline.get(r) !== t.fingerprint
        if (incompatible.length) Object.assign(d, { action: 'conflict', reason: 'incompatible', incompatible, proposed: wanted })
        else if (touched) Object.assign(d, { action: 'conflict', reason: 'changed_in_target', proposed: wanted, resolvable: true })
        else Object.assign(d, { action: wanted, reason: wanted === 'add' ? 'new' : wanted === 'archive' ? 'archived_in_source' : 'changed_in_source' })
      }
      items.push(d)
    }
    for (const t of state.items) {
      const r = ref(t.kind, t.key)
      if (inPackage.has(r)) continue
      const k = kindOf.get(t.kind)!
      const d: DiffItem = { ...base(k, t.key, k.label(t)), action: 'unchanged', reason: t.status === 'archived' ? 'already_archived' : 'not_in_package_kept' }
      if (t.status === 'active' && k.archivable) {
        d.changes = diffValues({ status: 'active' }, { status: 'archived' })
        d.sensitive = k.sensitive?.(ctx, t, null) ?? []
        if (baseline.get(r) === t.fingerprint) Object.assign(d, { action: 'archive', reason: 'not_in_package' })
        else Object.assign(d, { action: 'conflict', reason: 'changed_in_target', proposed: 'archive', resolvable: true })
      }
      items.push(d)
    }
    const targetFingerprint = sha256(canonical(state.items.map((i) => ({ kind: i.kind, key: i.key, fingerprint: i.fingerprint }))))
    return { items, targetFingerprint, current }
  }

  // Zápis plánu: nejdřív přidání a změny podle pořadí druhů, pak archivace v opačném pořadí, aby odkazovaná položka
  // nezanikla dřív než odkazující. dryRun každou položku zapíše v savepointu a chybu přiřadí položce, nic nezůstane.
  async function execute(ctx: RequestContext, pkg: ConfigPackage, items: DiffItem[], current: Map<string, PackageItem>, overwrite: Set<string> | 'all', dryRun: boolean, importId: string) {
    const note = `config-import:${importId}`
    const tx = ctx.db as Tx
    const actx = applyContext(ctx)
    const refs = refsFor(actx, resolvers)
    const byRef = new Map(pkg.items.map((i) => [ref(i.kind, i.key), i]))
    const effective = (d: DiffItem): Action | null =>
      d.action === 'add' || d.action === 'change' || d.action === 'archive' ? d.action : d.action === 'conflict' && d.proposed && d.resolvable && (overwrite === 'all' || overwrite.has(ref(d.kind, d.key))) ? d.proposed : null
    const todo = items.filter((d) => effective(d) && d.errors.length === 0)
    const steps = [...todo.filter((d) => effective(d) !== 'archive'), ...todo.filter((d) => effective(d) === 'archive').reverse()]
    const failures = new Map<string, { field: string; message: Msg }[]>()
    if (dryRun) await sql`SAVEPOINT config_dry_run`.execute(tx)
    for (const d of steps) {
      const k = kindOf.get(d.kind)!
      const r = ref(d.kind, d.key)
      const t = current.get(r) ?? null
      const run = async () => {
        if (effective(d) === 'archive') await k.archive!(actx, t!, note)
        else await k.apply(actx, byRef.get(r)!, t, refs, note)
      }
      if (!dryRun) {
        try {
          await run()
        } catch (e) {
          throw problems.validation(itemErrors(e).map((x) => ({ field: `${r}:${x.field}`, message: x.message })))
        }
        continue
      }
      await sql`SAVEPOINT config_item`.execute(tx)
      try {
        await run()
        await sql`RELEASE SAVEPOINT config_item`.execute(tx)
      } catch (e) {
        await sql`ROLLBACK TO SAVEPOINT config_item`.execute(tx)
        failures.set(r, itemErrors(e))
      }
    }
    if (dryRun) await sql`ROLLBACK TO SAVEPOINT config_dry_run`.execute(tx)
    return { failures, changed: steps.map((d) => ref(d.kind, d.key)) }
  }

  function summarize(items: DiffItem[]) {
    const s = { add: 0, change: 0, archive: 0, unchanged: 0, conflict: 0 }
    for (const d of items) s[d.action]++
    return s
  }

  async function approvalReasons(ctx: RequestContext, items: DiffItem[], overwrite: Set<string> | 'all') {
    const reasons: string[] = []
    const counts = (d: DiffItem) => d.action === 'add' || d.action === 'change' || d.action === 'archive' || (d.action === 'conflict' && d.resolvable && (overwrite === 'all' || overwrite.has(ref(d.kind, d.key))))
    if (items.some((d) => counts(d) && d.sensitive.length)) reasons.push('sensitive_permissions')
    if ((await ctx.policies.get<string>('config_import_approval')) === 'always' && items.some(counts)) reasons.push('policy')
    return reasons
  }

  function view(ctx: RequestContext, r: ImportRow) {
    const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null)
    const hideMargin = !ctx.principal.has('crm:products:cost')
    const items = (r.items as DiffItem[]).map((d) => ({
      ...d,
      // Práh marže pravidla slev vidí jen držitel crm:products:cost stejně jako v nastavení pravidel slev.
      changes: hideMargin && d.kind === 'discount_rule' ? d.changes.filter((c) => !c.path.startsWith('max_margin_percent')) : d.changes,
    }))
    return {
      id: r.id,
      status: r.status,
      file_name: r.file_name,
      package_fingerprint: r.package_fingerprint,
      format_version: r.format_version,
      contract_version: r.contract_version,
      source_environment: r.source_environment,
      summary: r.summary,
      items,
      skipped: r.skipped,
      requires_approval: r.requires_approval,
      approval_reasons: r.approval_reasons,
      overwrite: r.overwrite,
      reason: r.reason,
      created_by: r.created_by,
      created_at: iso(r.created_at),
      requested_by: r.requested_by,
      requested_at: iso(r.requested_at),
      expires_at: iso(r.expires_at),
      decided_by: r.decided_by,
      decided_at: iso(r.decided_at),
      decision_comment: r.decision_comment,
      applied_by: r.applied_by,
      applied_at: iso(r.applied_at),
      version: r.version,
    }
  }

  // Zprávy chyb položek se ukládají jako klíče textů a překládají až při čtení v jazyce čtenáře (ADR-110).
  async function localizedView(ctx: RequestContext, r: ImportRow) {
    const t = await ctx.localization.translator(await ctx.localization.locale(ctx.principal.id))
    const v = view(ctx, r)
    return { ...v, items: v.items.map((d) => ({ ...d, errors: d.errors.map((e) => ({ field: e.field, message: t(e.message) })) })) }
  }

  async function load(ctx: RequestContext, id: string, forUpdate: boolean) {
    let q = ctx.db.selectFrom('config.imports').selectAll().where('id', '=', id)
    if (forUpdate) q = q.forUpdate()
    const r = await q.executeTakeFirst()
    if (!r) throw problems.notFound()
    return r
  }

  const audit = (ctx: RequestContext, action: string, id: string, fields: string[], reason: string | null = null) =>
    writeAudit(ctx.db, { actorType: 'user', actorId: ctx.principal.id, action, entityType: 'config_import', entityId: id, changedFields: fields, reason, correlationId: ctx.correlationId })

  // Aplikace podle uloženého náhledu. Stav cíle se musí shodovat se stavem při náhledu, jinak by se aplikovalo něco jiného,
  // než kdo viděl a schválil. Pak se zapíšou položky a otisky po importu, aby další import poznal změny v cíli.
  async function applyNow(ctx: RequestContext, r: ImportRow) {
    const pkg = r.package as unknown as ConfigPackage
    const fresh = await plan(ctx, pkg)
    if (fresh.targetFingerprint !== r.target_fingerprint) throw problems.conflict(msg('api.config.cil_se_zmenil'))
    const overwrite = new Set(r.overwrite)
    const { changed } = await execute(ctx, pkg, fresh.items, fresh.current, overwrite, false, r.id)
    const after = await readState(ctx, pkg.kinds.map((k) => kindOf.get(k)!))
    const keep = new Set([...pkg.items.map((i) => ref(i.kind, i.key)), ...changed])
    const rows = after.items.filter((i) => keep.has(ref(i.kind, i.key))).map((i) => ({ kind: i.kind, key: i.key, fingerprint: i.fingerprint, import_id: r.id, applied_at: new Date() }))
    if (rows.length) {
      await (ctx.db as Tx)
        .insertInto('config.item_state')
        .values(rows)
        .onConflict((oc) => oc.columns(['kind', 'key']).doUpdateSet((eb) => ({ fingerprint: eb.ref('excluded.fingerprint'), import_id: eb.ref('excluded.import_id'), applied_at: eb.ref('excluded.applied_at') })))
        .execute()
    }
    return changed
  }

  const expiryJob: Job = {
    name: 'config.import_approval_expiry',
    intervalSeconds: 300,
    async run(job) {
      const due = await job.tx.selectFrom('config.imports').select(['id', 'version']).where('status', '=', 'pending_approval').where('expires_at', '<', new Date()).forUpdate().skipLocked().execute()
      for (const r of due) {
        await job.tx.updateTable('config.imports').set({ status: 'expired', version: r.version + 1 }).where('id', '=', r.id).execute()
        await job.audit('config.import_expired', 'config_import', r.id)
      }
      return due.length
    },
  }

  // Úklid historie importů podle politiky config_import_retention_days. Čekající import zůstává do rozhodnutí nebo vypršení.
  const retentionJob: Job = {
    name: 'config.import_retention',
    intervalSeconds: 3600,
    async run(job) {
      const days = await job.policies.get<number>('config_import_retention_days')
      const cutoff = new Date(Date.now() - days * 86_400_000)
      const r = await job.tx.deleteFrom('config.imports').where('created_at', '<', cutoff).where('status', '!=', 'pending_approval').executeTakeFirst()
      return Number(r.numDeletedRows)
    },
  }

  function parsePackage(body: unknown): ConfigPackage {
    const errors = deps ? deps.validate(body) : [{ field: 'package', message: msg('api.config.schema_neni_k_dispozici') }]
    if (errors.length) throw problems.validation(errors)
    return body as ConfigPackage
  }

  return {
    id: 'config',
    category: 'extension',
    dependsOn: ['platform'],
    migrations: 'config',
    personalData: false,
    erasurePhase: null,
    // Klasifikace sloupců pro anonymizaci kopie databáze v sandboxu (ADR-213).
    anonymization: {
      personal: {},
      safe: [
        'config.imports.approval_reasons',
        'config.imports.contract_version',
        'config.imports.decision_comment',
        'config.imports.file_name',
        'config.imports.items',
        'config.imports.overwrite',
        'config.imports.package',
        'config.imports.package_fingerprint',
        'config.imports.reason',
        'config.imports.skipped',
        'config.imports.source_environment',
        'config.imports.status',
        'config.imports.summary',
        'config.imports.target_fingerprint',
        'config.item_state.fingerprint',
        'config.item_state.key',
        'config.item_state.kind',
      ],
    },
    jobs: [expiryJob, retentionJob],
    replays: {
      createConfigImport: replayById('getConfigImport'),
      applyConfigImport: replayById('getConfigImport'),
      decideConfigImport: replayById('getConfigImport'),
      withdrawConfigImport: replayById('getConfigImport'),
    },
    operations: {
      // Export celé konfigurace zapnutých modulů. Druh bez oprávnění exportujícího se vynechá s důvodem forbidden.
      async exportConfigPackage(ctx) {
        const list = await enabledKinds(ctx)
        const state = await readState(ctx, list)
        const exported = new Set(list.filter((k) => !state.skipped.some((s) => s.kind === k.kind && s.key === '*')))
        const pkg: ConfigPackage = {
          format: CONFIG_FORMAT,
          format_version: CONFIG_FORMAT_VERSION,
          contract_version: deps?.contractVersion ?? '0.0.0',
          exported_at: new Date().toISOString(),
          source: { environment: deps?.environment ?? null },
          modules: [...new Set([...exported].map((k) => k.module))].sort(),
          kinds: [...exported].map((k) => k.kind),
          items: state.items,
          skipped: state.skipped,
          fingerprint: packageFingerprint(state.items),
        }
        await audit(ctx, 'config.exported', pkg.fingerprint, pkg.kinds)
        const day = pkg.exported_at.slice(0, 10)
        return { status: 200, body: pkg, headers: { 'Cache-Control': 'no-store', 'Content-Disposition': `attachment; filename="crm-konfigurace-${day}.json"` } }
      },

      async listConfigImports(ctx) {
        const limit: number = ctx.query.limit
        const cursor = decodeCursor(ctx.query.cursor)
        let q = ctx.db.selectFrom('config.imports').selectAll().select(timeText('created_at'))
        if (ctx.query.status) q = q.where('status', '=', ctx.query.status)
        if (cursor) {
          const t = cursorTime(cursor.t)
          q = q.where((eb) => eb.or([eb('created_at', '<', t), eb.and([eb('created_at', '=', t), eb('id', '<', cursor.id)])]))
        }
        const rows = await q.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(limit + 1).execute()
        const page = rows.slice(0, limit)
        const last = page.at(-1)
        // Seznam nenese položky rozdílu, jen souhrn, detail je v getConfigImport.
        const items = page.map((r) => {
          const { items: _items, ...rest } = view(ctx, r)
          void _items
          return rest
        })
        return { status: 200, body: { items, next_cursor: rows.length > limit && last ? encodeCursor({ t: last.cursor_t, id: last.id }) : null } }
      },

      async getConfigImport(ctx) {
        const r = await load(ctx, ctx.params.id, false)
        return { status: 200, body: await localizedView(ctx, r), headers: { ETag: etag(r.version) } }
      },

      // Původní balíček importu ke stažení, například pro nový náhled proti aktuálnímu stavu cíle.
      async getConfigImportPackage(ctx) {
        const r = await load(ctx, ctx.params.id, false)
        return { status: 200, body: r.package, headers: { 'Cache-Control': 'no-store' } }
      },

      // Náhled rozdílů: kontrola schématu a kompatibility, rozdíl proti cíli a zkušební zápis v savepointu, který odhalí
      // chyby validace položek. Nic se nezmění kromě uloženého náhledu a auditu.
      async createConfigImport(ctx) {
        const pkg = parsePackage(ctx.body.package)
        const enabled = new Set<string>()
        for (const m of domain) if (await ctx.features.moduleEnabled(m.id)) enabled.add(m.id)
        const errors = compatibility(ctx, pkg, enabled)
        if (errors.length) throw problems.validation(errors)
        const id = randomUUID()
        const p = await plan(ctx, pkg)
        const { failures } = await execute(ctx, pkg, p.items, p.current, 'all', true, id)
        const items = p.items.map((d) => {
          const f = failures.get(ref(d.kind, d.key))
          return f ? { ...d, action: 'conflict' as const, reason: 'invalid', proposed: d.proposed ?? (d.action as Action), resolvable: false, errors: f } : d
        })
        const reasons = await approvalReasons(ctx, items, 'all')
        const row = await (ctx.db as Tx)
          .insertInto('config.imports')
          .values({
            id,
            status: 'previewed',
            file_name: ctx.body.file_name ?? null,
            package: JSON.stringify(pkg),
            package_fingerprint: pkg.fingerprint,
            format_version: pkg.format_version,
            contract_version: pkg.contract_version,
            source_environment: pkg.source.environment,
            target_fingerprint: p.targetFingerprint,
            items: JSON.stringify(items),
            skipped: JSON.stringify(pkg.skipped),
            summary: JSON.stringify(summarize(items)),
            requires_approval: reasons.length > 0,
            approval_reasons: reasons,
            created_by: ctx.principal.id,
            version: 1,
          })
          .returningAll()
          .executeTakeFirstOrThrow()
        await audit(ctx, 'config.import_previewed', id, pkg.kinds)
        return { status: 201, body: await localizedView(ctx, row), headers: { ETag: etag(1) } }
      },

      // Aplikace náhledu v jedné transakci. Konflikt změny v cíli jde přepsat jen výslovně v overwrite, nekompatibilní
      // a neplatná položka aplikaci zastaví. Citlivá oprávnění rolí nebo politika always vyžadují schválení druhou osobou.
      async applyConfigImport(ctx) {
        const r = await load(ctx, ctx.params.id, true)
        requireVersion(ctx.ifMatch, r.version)
        if (r.status !== 'previewed') throw problems.invalidTransition(msg('api.config.import_neni_v_nahledu'))
        const items = r.items as DiffItem[]
        const overwrite: string[] = [...new Set<string>(ctx.body.overwrite ?? [])]
        const resolvable = new Set(items.filter((d) => d.action === 'conflict' && d.resolvable).map((d) => ref(d.kind, d.key)))
        const unknown = overwrite.filter((o) => !resolvable.has(o))
        if (unknown.length) throw problems.validation(unknown.map((o) => ({ field: 'overwrite', message: msg('api.config.prepis_neni_konflikt', { item: o }) })))
        const blocking = items.filter((d) => d.action === 'conflict' && !(d.resolvable && overwrite.includes(ref(d.kind, d.key))))
        if (blocking.length) throw problems.conflict(msg('api.config.nevyresene_konflikty', { count: blocking.length }))
        const reasons = await approvalReasons(ctx, items, new Set(overwrite))
        const tx = ctx.db as Tx
        if (reasons.length) {
          // Náhled se ověří proti cíli i před žádostí, aby schvalovatel neschvaloval zastaralý rozdíl.
          if ((await plan(ctx, r.package as unknown as ConfigPackage)).targetFingerprint !== r.target_fingerprint) throw problems.conflict(msg('api.config.cil_se_zmenil'))
          const updated = await tx
            .updateTable('config.imports')
            .set({ status: 'pending_approval', overwrite, reason: ctx.body.reason, requires_approval: true, approval_reasons: reasons, requested_by: ctx.principal.id, requested_at: new Date(), expires_at: new Date(Date.now() + APPROVAL_DAYS * 86_400_000), version: r.version + 1 })
            .where('id', '=', r.id)
            .returningAll()
            .executeTakeFirstOrThrow()
          await audit(ctx, 'config.import_requested', r.id, reasons, ctx.body.reason)
          return { status: 202, body: await localizedView(ctx, updated), headers: { ETag: etag(updated.version) } }
        }
        const changed = await applyNow(ctx, { ...r, overwrite })
        const updated = await tx
          .updateTable('config.imports')
          .set({ status: 'applied', overwrite, reason: ctx.body.reason, applied_by: ctx.principal.id, applied_at: new Date(), version: r.version + 1 })
          .where('id', '=', r.id)
          .returningAll()
          .executeTakeFirstOrThrow()
        await audit(ctx, 'config.import_applied', r.id, changed, ctx.body.reason)
        return { status: 200, body: await localizedView(ctx, updated), headers: { ETag: etag(updated.version) } }
      },

      // Schválení druhou osobou s crm:settings:admin (ADR-78). Schválení zapíše balíček s oprávněními schvalovatele,
      // takže položku, kterou by schvalovatel ručně změnit nesměl, nezapíše ani import.
      async decideConfigImport(ctx) {
        const r = await load(ctx, ctx.params.id, true)
        requireVersion(ctx.ifMatch, r.version)
        if (r.status !== 'pending_approval') throw problems.invalidTransition(msg('api.config.import_neceka_na_schvaleni'))
        if (r.requested_by === ctx.principal.id) throw problems.notAllowed(msg('api.config.schvalovatel_jiny'))
        const b = ctx.body
        if (b.decision === 'reject' && !b.comment) throw problems.validation([{ field: 'comment', message: msg('api.config.povinne_pro_reject') }])
        const tx = ctx.db as Tx
        let changed: string[] = []
        if (b.decision === 'approve') changed = await applyNow(ctx, r)
        const status = b.decision === 'approve' ? 'applied' : 'rejected'
        const updated = await tx
          .updateTable('config.imports')
          .set({
            status,
            decided_by: ctx.principal.id,
            decided_at: new Date(),
            decision_comment: b.comment ?? null,
            ...(status === 'applied' ? { applied_by: ctx.principal.id, applied_at: new Date() } : {}),
            version: r.version + 1,
          })
          .where('id', '=', r.id)
          .returningAll()
          .executeTakeFirstOrThrow()
        await audit(ctx, status === 'applied' ? 'config.import_approved' : 'config.import_rejected', r.id, changed, b.comment ?? null)
        return { status: 200, body: await localizedView(ctx, updated), headers: { ETag: etag(updated.version) } }
      },

      async withdrawConfigImport(ctx) {
        const r = await load(ctx, ctx.params.id, true)
        requireVersion(ctx.ifMatch, r.version)
        if (r.status !== 'pending_approval') throw problems.invalidTransition(msg('api.config.import_neceka_na_schvaleni'))
        if (r.requested_by !== ctx.principal.id) throw problems.notAllowed(msg('api.config.stahnout_jen_zadatel'))
        const updated = await (ctx.db as Tx)
          .updateTable('config.imports')
          .set({ status: 'withdrawn', decision_comment: ctx.body.reason, version: r.version + 1 })
          .where('id', '=', r.id)
          .returningAll()
          .executeTakeFirstOrThrow()
        await audit(ctx, 'config.import_withdrawn', r.id, [], ctx.body.reason)
        return { status: 200, body: await localizedView(ctx, updated), headers: { ETag: etag(updated.version) } }
      },
    },
  }
}
