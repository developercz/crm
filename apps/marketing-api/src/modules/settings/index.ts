import { writeAudit } from '../../platform/audit.js'
import type { Contract } from '../../platform/contract.js'
import { json, type TenantTx } from '../../platform/db.js'
import { etag, requireVersion } from '../../platform/http.js'
import type { ModuleDefinition } from '../../platform/modules.js'
import type { PolicyReader } from '../../platform/policies.js'
import { msg, problems } from '../../platform/problem.js'

// Politiky tenanta a povolené původy formulářů (CLAUDE.md, ADR-231). Odebraný původ přestane platit u všech formulářů,
// protože formulář používá průnik svých původů s aktivními původy tenanta.
export type SenderIdentity = { legalName: string; address: string; registration: string | null }

export type SettingsPort = {
  activeOrigins(tx: TenantTx): Promise<string[]>
  // Identifikace odesílatele pro patičku obchodního sdělení, null dokud ji správce nevyplní (ADR-260).
  senderIdentity(tx: TenantTx): Promise<SenderIdentity | null>
}

async function policyVersion(tx: TenantTx): Promise<number> {
  await tx.insertInto('settings.policy_state').values({ tenant_id: tx.tenantId, changed_by: null, changed_at: null }).onConflict((oc) => oc.column('tenant_id').doNothing()).execute()
  return (await tx.selectFrom('settings.policy_state').select('version').executeTakeFirstOrThrow()).version
}

export function settingsModule(deps: { contract: Contract; policies: PolicyReader }): { module: ModuleDefinition; port: SettingsPort } {
  const port: SettingsPort = {
    async activeOrigins(tx) {
      return (await tx.selectFrom('settings.allowed_origins').select('origin').where('removed_at', 'is', null).orderBy('origin').execute()).map((r) => r.origin)
    },
    async senderIdentity(tx) {
      const r = await tx.selectFrom('settings.sender_identity').select(['legal_name', 'address', 'registration']).executeTakeFirst()
      return r ? { legalName: r.legal_name, address: r.address, registration: r.registration } : null
    },
  }
  const identityBody = async (tx: TenantTx) => {
    const r = await tx.selectFrom('settings.sender_identity').select(['legal_name', 'address', 'registration', 'version', 'changed_at']).executeTakeFirst()
    return r ? { legal_name: r.legal_name, address: r.address, registration: r.registration, version: r.version, updated_at: r.changed_at.toISOString() } : { legal_name: null, address: null, registration: null, version: 0, updated_at: null }
  }
  const policiesBody = async (tx: TenantTx) => ({ values: await deps.policies.all(tx), defaults: deps.contract.policyDefaults, version: await policyVersion(tx) })
  return {
    port,
    module: {
      id: 'settings',
      category: 'platform',
      dependsOn: ['tenants'],
      schema: 'settings',
      operations: {
        async getPolicies(ctx) {
          const body = await policiesBody(ctx.tx)
          return { status: 200, body, headers: { ETag: etag(body.version) } }
        },
        async updatePolicies(ctx) {
          const { values } = ctx.body as { values: Record<string, unknown>; reason: string }
          requireVersion(ctx.ifMatch, await policyVersion(ctx.tx))
          const merged = { ...(await deps.policies.all(ctx.tx)), ...values }
          const errors = deps.contract.validatePolicies(merged)
          // Okno odesílání řad musí mít konec po začátku, jinak by se nikdy neotevřelo (ADR-303).
          const w = merged.sequence_send_window as { start?: string; end?: string } | undefined
          if (!errors.length && w?.start && w.end && w.end <= w.start) errors.push({ field: 'values.sequence_send_window.end', message: msg('api.settings.konec_okna_pred_zacatkem') })
          if (errors.length) throw problems.validation(errors)
          for (const [key, value] of Object.entries(values)) {
            await ctx.tx
              .insertInto('settings.policies')
              .values({ tenant_id: ctx.tenantId, key, value: json(value), changed_by: ctx.principal.id, changed_at: new Date() })
              .onConflict((oc) => oc.columns(['tenant_id', 'key']).doUpdateSet({ value: json(value), changed_by: ctx.principal.id, changed_at: new Date() }))
              .execute()
          }
          await ctx.tx.updateTable('settings.policy_state').set((eb) => ({ version: eb('version', '+', 1), changed_by: ctx.principal.id, changed_at: new Date() })).execute()
          // Důvod změny se do auditu nepřenáší, mohl by obsahovat osobní údaj. Audit nese názvy politik.
          await writeAudit(ctx.tx, { actorType: 'user', actorId: ctx.principal.id, action: 'settings.policies_changed', entityType: 'policies', entityId: null, changedFields: Object.keys(values), correlationId: ctx.correlationId })
          const body = await policiesBody(ctx.tx)
          return { status: 200, body, headers: { ETag: etag(body.version) } }
        },
        async getSenderIdentity(ctx) {
          const body = await identityBody(ctx.tx)
          return { status: 200, body, headers: { ETag: etag(body.version) } }
        },
        async updateSenderIdentity(ctx) {
          const b = ctx.body as { legal_name: string; address: string; registration: string | null }
          const current = await identityBody(ctx.tx)
          requireVersion(ctx.ifMatch, current.version)
          const values = { legal_name: b.legal_name.trim(), address: b.address.trim(), registration: b.registration?.trim() || null, changed_by: ctx.principal.id, changed_at: new Date() }
          const errors = (['legal_name', 'address'] as const).filter((k) => !values[k]).map((k) => ({ field: k, message: msg('api.schema.min_length', { limit: 1 }) }))
          if (errors.length) throw problems.validation(errors)
          await ctx.tx
            .insertInto('settings.sender_identity')
            .values({ tenant_id: ctx.tenantId, ...values })
            .onConflict((oc) => oc.column('tenant_id').doUpdateSet((eb) => ({ ...values, version: eb('settings.sender_identity.version', '+', 1) })))
            .execute()
          await writeAudit(ctx.tx, { actorType: 'user', actorId: ctx.principal.id, action: 'settings.sender_identity_changed', entityType: 'sender_identity', entityId: null, changedFields: ['legal_name', 'address', 'registration'], correlationId: ctx.correlationId })
          const body = await identityBody(ctx.tx)
          return { status: 200, body, headers: { ETag: etag(body.version) } }
        },
        async listAllowedOrigins(ctx) {
          const rows = await ctx.tx.selectFrom('settings.allowed_origins').select(['id', 'origin', 'created_at']).where('removed_at', 'is', null).orderBy('origin').execute()
          return { status: 200, body: { items: rows.map((r) => ({ ...r, created_at: r.created_at.toISOString() })) } }
        },
        async createAllowedOrigin(ctx) {
          const { origin } = ctx.body as { origin: string }
          const normalized = new URL(origin).origin
          if (normalized !== origin) throw problems.validation([{ field: 'origin', message: msg('api.settings.puvod_neni_normalizovany', { origin: normalized }) }])
          const exists = await ctx.tx.selectFrom('settings.allowed_origins').select('id').where('origin', '=', origin).where('removed_at', 'is', null).executeTakeFirst()
          if (exists) throw problems.conflict(msg('api.settings.puvod_existuje'))
          const row = await ctx.tx.insertInto('settings.allowed_origins').values({ tenant_id: ctx.tenantId, origin, created_by: ctx.principal.id, removed_at: null }).returning(['id', 'origin', 'created_at']).executeTakeFirstOrThrow()
          await writeAudit(ctx.tx, { actorType: 'user', actorId: ctx.principal.id, action: 'settings.origin_added', entityType: 'allowed_origin', entityId: row.id, correlationId: ctx.correlationId })
          return { status: 201, body: { ...row, created_at: row.created_at.toISOString() } }
        },
        async removeAllowedOrigin(ctx) {
          const r = await ctx.tx.updateTable('settings.allowed_origins').set({ removed_at: new Date() }).where('id', '=', String(ctx.params.id)).where('removed_at', 'is', null).executeTakeFirst()
          if (!Number(r.numUpdatedRows)) throw problems.notFound()
          await writeAudit(ctx.tx, { actorType: 'user', actorId: ctx.principal.id, action: 'settings.origin_removed', entityType: 'allowed_origin', entityId: String(ctx.params.id), correlationId: ctx.correlationId })
          return { status: 204 }
        },
      },
    },
  }
}
