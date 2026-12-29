import { etag } from '../../platform/http.js'
import { problems } from '../../platform/problem.js'
import type { Localization } from '../../platform/i18n.js'
import type { ModuleDefinition } from '../../platform/modules.js'
import type { TenantTx } from '../../platform/db.js'

// Registr tenantů (ADR-229, ADR-241). Jediný tenant první verze zakládá migrace, správa tenantů přijde s M14.
export type TenantInfo = { id: string; name: string; defaultLocale: string; timeZone: string }

export type TenantsPort = { info(tx: TenantTx): Promise<TenantInfo> }

export function tenantsModule(deps: { localization: Localization }): { module: ModuleDefinition; port: TenantsPort } {
  const port: TenantsPort = {
    async info(tx) {
      const t = await tx.selectFrom('tenants.tenants').select(['id', 'name', 'default_locale', 'time_zone']).where('id', '=', tx.tenantId).executeTakeFirst()
      if (!t) throw problems.unauthorized()
      return { id: t.id, name: t.name, defaultLocale: t.default_locale, timeZone: t.time_zone }
    },
  }
  return {
    port,
    module: {
      id: 'tenants',
      category: 'platform',
      dependsOn: [],
      schema: 'tenants',
      operations: {
        async getCurrentUser(ctx) {
          const t = await port.info(ctx.tx)
          return {
            status: 200,
            body: { id: ctx.principal.id, display_name: ctx.principal.displayName, roles: ctx.principal.roles, permissions: ctx.principal.permissions, tenant: { id: t.id, name: t.name, default_locale: t.defaultLocale, time_zone: t.timeZone } },
          }
        },
        // Texty UI webu (ADR-96, ADR-108). Patří k platformě tenanta, protože jazyk se doplňuje z výchozího jazyka tenanta.
        async getMessageBundle(ctx) {
          const locale = String(ctx.params.locale)
          const bundle = deps.localization.bundle(locale)
          if (!bundle) throw problems.notFound()
          const web = Object.fromEntries(Object.entries(bundle).filter(([k]) => k.startsWith('web.') || k.startsWith('api.')))
          return { status: 200, body: { locale, messages: web }, headers: { ETag: etag(1), 'Cache-Control': 'no-cache' } }
        },
      },
    },
  }
}
