import type { Selectable } from 'kysely'
import type { ModuleDefinition, RequestContext } from '../../platform/modules.js'
import type { Database, Db, Tx } from '../../platform/db.js'
import { problems } from '../../platform/problem.js'
import { etag, requireVersion } from '../../platform/http.js'
import { writeAudit } from '../../platform/audit.js'

type ReasonCode = Selectable<Database['settings.reason_codes']>
export type ReasonList = 'lead_disqualification' | 'deal_loss'

function toReasonCode(r: ReasonCode) {
  return {
    list: r.list,
    code: r.code,
    label: r.label,
    label_translations: r.label_translations ?? {},
    active: r.active,
    order: r.order,
    version: r.version,
  }
}

// Veřejné API modulu pro ostatní moduly. Do schématu settings jiné moduly přímo nepřistupují (ADR-35).
export async function isActiveReasonCode(db: Db | Tx, list: ReasonList, code: string): Promise<boolean> {
  const row = await db.selectFrom('settings.reason_codes').select('active').where('list', '=', list).where('code', '=', code).executeTakeFirst()
  return row?.active === true
}

// Klíče překladů musí být registrované jazyky, jinak 422 (LocalizedTexts, ADR-96).
export async function checkTranslations(ctx: RequestContext, field: string, value: Record<string, string> | undefined) {
  if (!value) return
  const known = await ctx.policies.locales()
  const unknown = Object.keys(value).filter((k) => !known.includes(k))
  if (unknown.length) throw problems.validation(unknown.map((k) => ({ field: `${field}.${k}`, message: 'jazyk není registrovaný' })))
}

export const settingsModule: ModuleDefinition = {
  id: 'settings',
  category: 'platform',
  dependsOn: ['platform'],
  migrations: 'settings',
  personalData: false,
  erasurePhase: null,
  operations: {
    async listReasonCodes(ctx) {
      let q = ctx.db.selectFrom('settings.reason_codes').selectAll()
      if (ctx.query.list) q = q.where('list', '=', ctx.query.list)
      if (!ctx.query.include_inactive) q = q.where('active', '=', true)
      const rows = await q.orderBy('list').orderBy('order').orderBy('code').execute()
      return { status: 200, body: { items: rows.map(toReasonCode) } }
    },

    async createReasonCode(ctx) {
      const tx = ctx.db as Tx
      const b = ctx.body
      await checkTranslations(ctx, 'label_translations', b.label_translations)
      const row = await tx
        .insertInto('settings.reason_codes')
        .values({
          list: b.list,
          code: b.code,
          label: b.label,
          label_translations: JSON.stringify(b.label_translations ?? {}),
          active: b.active ?? true,
          order: b.order ?? 0,
          version: 1,
        })
        .returningAll()
        .executeTakeFirstOrThrow()
        .catch((e) => {
          // Kód je neměnný a nelze ho znovu použít ani po deaktivaci (ADR-47).
          if (e?.code === '23505') throw problems.conflict('Kód v číselníku už existuje (ADR-47)')
          throw e
        })
      await writeAudit(tx, {
        actorType: 'user',
        actorId: ctx.principal.id,
        action: 'settings.reason_code_created',
        entityType: 'reason_code',
        entityId: `${row.list}/${row.code}`,
        changedFields: Object.keys(b),
        correlationId: ctx.correlationId,
      })
      return { status: 201, body: toReasonCode(row), headers: { ETag: etag(1) } }
    },

    async updateReasonCode(ctx) {
      const tx = ctx.db as Tx
      const row = await tx
        .selectFrom('settings.reason_codes')
        .selectAll()
        .where('list', '=', ctx.params.list)
        .where('code', '=', ctx.params.code)
        .forUpdate()
        .executeTakeFirst()
      if (!row) throw problems.notFound()
      requireVersion(ctx.ifMatch, row.version)
      const b = ctx.body
      await checkTranslations(ctx, 'label_translations', b.label_translations)
      const changes: Record<string, unknown> = {}
      if (b.label !== undefined && b.label !== row.label) changes.label = b.label
      if (b.active !== undefined && b.active !== row.active) changes.active = b.active
      if (b.order !== undefined && b.order !== row.order) changes.order = b.order
      if (b.label_translations !== undefined) changes.label_translations = JSON.stringify(b.label_translations)
      const changed = Object.keys(changes)
      if (!changed.length) return { status: 200, body: toReasonCode(row), headers: { ETag: etag(row.version) } }
      const updated = await tx
        .updateTable('settings.reason_codes')
        .set({ ...changes, version: row.version + 1 })
        .where('list', '=', row.list)
        .where('code', '=', row.code)
        .returningAll()
        .executeTakeFirstOrThrow()
      await writeAudit(tx, {
        actorType: 'user',
        actorId: ctx.principal.id,
        action: 'settings.reason_code_updated',
        entityType: 'reason_code',
        entityId: `${row.list}/${row.code}`,
        changedFields: changed,
        correlationId: ctx.correlationId,
      })
      return { status: 200, body: toReasonCode(updated), headers: { ETag: etag(updated.version) } }
    },
  },
}
