import { randomUUID } from 'node:crypto'
import type { Selectable } from 'kysely'
import type { OperationHandler, RequestContext } from '../../platform/modules.js'
import type { Database, Db, Tx } from '../../platform/db.js'
import { msg, problems, type FieldError } from '../../platform/problem.js'
import { etag, requireVersion } from '../../platform/http.js'
import { writeAudit } from '../../platform/audit.js'
import { checkTranslations } from '../settings/index.js'

export type ProcessType = 'presales' | 'discount_approval' | 'legal_review'
export type Outcome = 'none' | 'completed' | 'approved' | 'rejected' | 'cancelled'

export type StageDef = {
  id: string
  // Stabilní klíč fáze pro balíček konfigurace (ADR-211). Chybí u fází založených v prostředí, klíčem je pak id.
  key?: string
  name: string
  name_translations?: Record<string, string>
  order: number
  completion: 'manual' | 'signature'
  can_reject: boolean
  terminal_outcome: Outcome
  assignee_role: string | null
  assignee_user_id: string | null
  sla_hours: number | null
}

export type DefinitionVersion = { definitionId: string; version: number; type: ProcessType; attachableTo: string[]; resolverRoles: string[]; stages: StageDef[] }

// Role, jejichž držitel smí být řešitelem fáze (ADR-175). Fáze s frontou role připouští jen tuto roli, jinak platí
// resolver_roles definice. Null znamená bez omezení rolí, rozhoduje jen crm:processes:write.
export function resolverRolesFor(def: Pick<DefinitionVersion, 'resolverRoles'>, stage: Pick<StageDef, 'assignee_role'>): string[] | null {
  if (stage.assignee_role) return [stage.assignee_role]
  return def.resolverRoles.length ? def.resolverRoles : null
}

// Práce z fronty role vyžaduje obě oprávnění. crm:processes:queue je citlivé, protože otevírá rodiče a posuzované
// přílohy všech podprocesů ve frontě mimo rozsah dat (ADR-99, ADR-175).
export const QUEUE_PERMISSIONS = ['crm:processes:write', 'crm:processes:queue'] as const

type DefRow = Selectable<Database['processes.definitions']>

const sorted = (stages: StageDef[]) => [...stages].sort((a, b) => a.order - b.order)

function toDefinition(d: DefRow) {
  return {
    id: d.id,
    type: d.type,
    name: d.name,
    name_translations: d.name_translations ?? {},
    attachable_to: d.attachable_to,
    resolver_roles: d.resolver_roles ?? [],
    stages: sorted(d.stages as StageDef[]).map(({ key: _key, ...s }) => ({ ...s, name_translations: s.name_translations ?? {} })),
    version: d.version,
    changed_by: d.changed_by ?? null,
    changed_at: d.changed_at ? new Date(d.changed_at).toISOString() : null,
  }
}

export async function currentDefinition(db: Db | Tx, type: ProcessType): Promise<DefinitionVersion | null> {
  const d = await db.selectFrom('processes.definitions').selectAll().where('type', '=', type).executeTakeFirst()
  return d ? { definitionId: d.id, version: d.version, type, attachableTo: d.attachable_to, resolverRoles: d.resolver_roles ?? [], stages: sorted(d.stages as StageDef[]) } : null
}

export async function definitionVersion(db: Db | Tx, definitionId: string, version: number, type: ProcessType): Promise<DefinitionVersion> {
  const v = await db
    .selectFrom('processes.definition_versions')
    .selectAll()
    .where('definition_id', '=', definitionId)
    .where('version', '=', version)
    .executeTakeFirstOrThrow()
  return { definitionId, version, type, attachableTo: v.attachable_to, resolverRoles: v.resolver_roles ?? [], stages: sorted(v.stages as StageDef[]) }
}

const FINAL: Record<ProcessType, Outcome> = { presales: 'completed', legal_review: 'completed', discount_approval: 'approved' }

// Pravidla ProcessDefinitionWrite a StageCompletion (ADR-54, ADR-63, ADR-72, ADR-74, ADR-76). Fázi signature posune jen
// obálka DocuSign, proto ji lze uložit jen s konektorem zapnutým v nasazení (ADR-144).
async function validate(ctx: RequestContext, type: ProcessType, b: { attachable_to: string[]; resolver_roles?: string[]; stages: Partial<StageDef>[] }, signatureAvailable: boolean): Promise<FieldError[]> {
  const errors: FieldError[] = []
  const stages = [...b.stages].sort((x, y) => x.order! - y.order!)
  if (new Set(stages.map((s) => s.order)).size !== stages.length) errors.push({ field: 'stages', message: msg('api.processes.poradi_fazi_musi_byt') })
  const last = stages.at(-1)
  if (!last || (last.terminal_outcome ?? 'none') === 'none') errors.push({ field: 'stages', message: msg('api.processes.posledni_faze_musi_mit') })
  else if (last.terminal_outcome !== FINAL[type]) errors.push({ field: 'stages', message: msg('api.processes.posledni_faze_musi_mit_terminal', { type, expected: FINAL[type] }) })
  stages.slice(0, -1).forEach((s) => {
    if ((s.terminal_outcome ?? 'none') !== 'none') errors.push({ field: 'stages', message: msg('api.processes.faze_pred_posledni_nesmi', { name: s.name }) })
  })
  const signatures = stages.filter((s) => s.completion === 'signature')
  if (signatures.length && type !== 'legal_review') errors.push({ field: 'stages', message: msg('api.processes.fazi_signature_smi_mit') })
  if (signatures.length > 1) errors.push({ field: 'stages', message: msg('api.processes.nejvys_jedna_faze_signature') })
  if (stages[0]?.completion === 'signature') errors.push({ field: 'stages', message: msg('api.processes.faze_signature_nesmi_byt') })
  if (signatures.length && !signatureAvailable) errors.push({ field: 'stages', message: msg('api.processes.faze_signature_bez_docusign') })
  if (type === 'discount_approval' && b.attachable_to.some((a) => a !== 'deal')) errors.push({ field: 'attachable_to', message: msg('api.processes.discount_approval_jen_na') })
  // Schvalovatele slev určují pravidla slev, role řešitelů pro ně nemají význam (ADR-50, ADR-175).
  const allowed = b.resolver_roles ?? []
  if (type === 'discount_approval' && allowed.length) errors.push({ field: 'resolver_roles', message: msg('api.processes.resolver_roles_schvaleni_slevy') })
  for (const [i, s] of b.stages.entries()) {
    if (s.assignee_role) {
      for (const p of QUEUE_PERMISSIONS) {
        if (!(await ctx.roleHas(s.assignee_role, p))) errors.push({ field: `stages.${i}.assignee_role`, message: msg('api.processes.role_nema_opravneni_fronty', { p }) })
      }
      if (allowed.length && !allowed.includes(s.assignee_role)) errors.push({ field: `stages.${i}.assignee_role`, message: msg('api.processes.fronta_mimo_resolver_roles') })
    }
    if (s.assignee_user_id) {
      const u = await ctx.knownUser(s.assignee_user_id)
      const roles = resolverRolesFor({ resolverRoles: allowed }, { assignee_role: s.assignee_role ?? null })
      if (!u?.active || !u.permissions.has('crm:processes:write')) errors.push({ field: `stages.${i}.assignee_user_id`, message: msg('api.processes.uzivatel_neni_znam_nebo') })
      else if (roles && !u.roles.some((r) => roles.includes(r))) errors.push({ field: `stages.${i}.assignee_user_id`, message: msg('api.processes.uzivatel_nema_roli_resitele') })
    }
  }
  return errors
}

function normalize(b: { stages: Partial<StageDef>[] }, previous: StageDef[]): StageDef[] {
  const known = new Map(previous.map((s) => [s.id, s]))
  return b.stages.map((s) => ({
    id: s.id && known.has(s.id) ? s.id : randomUUID(),
    // Klíč fáze z balíčku konfigurace zůstává i po ruční úpravě definice (ADR-211).
    ...(s.id && known.get(s.id)?.key ? { key: known.get(s.id)!.key } : {}),
    name: s.name!,
    name_translations: s.name_translations ?? {},
    order: s.order!,
    completion: s.completion ?? 'manual',
    can_reject: s.can_reject ?? false,
    terminal_outcome: s.terminal_outcome ?? 'none',
    assignee_role: s.assignee_role ?? null,
    assignee_user_id: s.assignee_user_id ?? null,
    sla_hours: s.sla_hours ?? null,
  }))
}

async function audit(ctx: RequestContext, action: string, id: string) {
  await writeAudit(ctx.db, { actorType: 'user', actorId: ctx.principal.id, action, entityType: 'process_definition', entityId: id, changedFields: ['name', 'resolver_roles', 'stages'], correlationId: ctx.correlationId })
}

// Je fáze signature v nasazení použitelná, tedy je zapnutý konektor DocuSign (ADR-144)?
export type SignatureAvailability = { signatureAvailable: boolean }

export const hasSignatureStage = (stages: StageDef[]) => stages.some((s) => s.completion === 'signature')

export function definitionOperations({ signatureAvailable }: SignatureAvailability): Record<string, OperationHandler> {
  return {
    async listProcessDefinitions(ctx) {
      const rows = await ctx.db.selectFrom('processes.definitions').selectAll().orderBy('type').execute()
      return { status: 200, body: { items: rows.map(toDefinition) } }
    },

    async createProcessDefinition(ctx) {
      const tx = ctx.db as Tx
      const b = ctx.body
      if (!b.type) throw problems.validation([{ field: 'type', message: msg('api.processes.povinne_pri_vytvoreni') }])
      const errors = await validate(ctx, b.type, b, signatureAvailable)
      if (errors.length) throw problems.validation(errors)
      await checkTranslations(ctx, 'name_translations', b.name_translations)
      const id = randomUUID()
      const stages = normalize(b, [])
      const row = await tx
        .insertInto('processes.definitions')
        .values({ id, type: b.type, name: b.name, name_translations: JSON.stringify(b.name_translations ?? {}), attachable_to: b.attachable_to, resolver_roles: b.resolver_roles ?? [], stages: JSON.stringify(stages), version: 1, changed_by: ctx.principal.id, changed_at: new Date() })
        .returningAll()
        .executeTakeFirstOrThrow()
        .catch((e) => {
          if (e?.code === '23505') throw problems.conflict(msg('api.processes.definice_tohoto_typu_uz'))
          throw e
        })
      await tx.insertInto('processes.definition_versions').values({ definition_id: id, version: 1, name: b.name, attachable_to: b.attachable_to, resolver_roles: b.resolver_roles ?? [], stages: JSON.stringify(stages) }).execute()
      await audit(ctx, 'process_definition.created', id)
      return { status: 201, body: toDefinition(row), headers: { ETag: etag(1) } }
    },

    async getProcessDefinition(ctx) {
      const row = await ctx.db.selectFrom('processes.definitions').selectAll().where('id', '=', ctx.params.id).executeTakeFirst()
      if (!row) throw problems.notFound()
      // Starší verze pro podproces, který na ní běží (ADR-54, ADR-115). ETag zůstává aktuální verze pro If-Match úpravy.
      const wanted: number | undefined = ctx.query.version
      if (wanted !== undefined && wanted !== row.version) {
        const v = await ctx.db.selectFrom('processes.definition_versions').selectAll().where('definition_id', '=', row.id).where('version', '=', wanted).executeTakeFirst()
        if (!v) throw problems.notFound()
        // Verze neukládá překlady názvu definice. Starší verze je proto vrací prázdné, aby se nemíchaly s aktuální verzí
        // a UI ukázalo název té verze. Překlady názvů fází jsou součástí uložených fází.
        return { status: 200, body: toDefinition({ ...row, name: v.name, name_translations: {}, attachable_to: v.attachable_to, resolver_roles: v.resolver_roles, stages: v.stages, version: v.version }), headers: { ETag: etag(row.version) } }
      }
      return { status: 200, body: toDefinition(row), headers: { ETag: etag(row.version) } }
    },

    async replaceProcessDefinition(ctx) {
      const tx = ctx.db as Tx
      const row = await tx.selectFrom('processes.definitions').selectAll().where('id', '=', ctx.params.id).forUpdate().executeTakeFirst()
      if (!row) throw problems.notFound()
      requireVersion(ctx.ifMatch, row.version)
      const b = ctx.body
      if (b.type && b.type !== row.type) throw problems.conflict(msg('api.processes.typ_definice_se_po'))
      const type = row.type as ProcessType
      const errors = await validate(ctx, type, b, signatureAvailable)
      if (errors.length) throw problems.validation(errors)
      await checkTranslations(ctx, 'name_translations', b.name_translations)
      const stages = normalize(b, row.stages as StageDef[])
      const version = row.version + 1
      const updated = await tx
        .updateTable('processes.definitions')
        .set({ name: b.name, name_translations: JSON.stringify(b.name_translations ?? {}), attachable_to: b.attachable_to, resolver_roles: b.resolver_roles ?? [], stages: JSON.stringify(stages), version, updated_at: new Date(), changed_by: ctx.principal.id, changed_at: new Date() })
        .where('id', '=', row.id)
        .returningAll()
        .executeTakeFirstOrThrow()
      // Běžící instance dobíhají podle verze platné při spuštění (ADR-54).
      await tx.insertInto('processes.definition_versions').values({ definition_id: row.id, version, name: b.name, attachable_to: b.attachable_to, resolver_roles: b.resolver_roles ?? [], stages: JSON.stringify(stages) }).execute()
      await audit(ctx, 'process_definition.replaced', row.id)
      return { status: 200, body: toDefinition(updated), headers: { ETag: etag(version) } }
    },
  }
}
