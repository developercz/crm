import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import pg from 'pg'
import { sql } from 'kysely'
import { checkTenantIsolation, findDestructive, grantRuntime } from '../src/platform/migrate.js'
import { createTestEnv, OTHER_TENANT, TENANT, type TestEnv } from './helpers.js'

// Izolace tenantů přes Row Level Security (ADR-229 bod 1).
describe('Row Level Security', () => {
  let env: TestEnv
  beforeAll(async () => {
    env = await createTestEnv()
    await env.tx(async (tx) => {
      await tx.insertInto('audience.subscribers').values({ tenant_id: TENANT, email: 'a@example.com', email_hash: Buffer.alloc(32, 1), first_name: null, last_name: null, locale: 'cs-CZ', source: 'api', crm_contact_id: null, crm_lead_id: null, confirmed_at: null, erased_at: null }).execute()
    })
    await env.tx(async (tx) => {
      await tx.insertInto('audience.subscribers').values({ tenant_id: OTHER_TENANT, email: 'b@example.com', email_hash: Buffer.alloc(32, 2), first_name: null, last_name: null, locale: 'cs-CZ', source: 'api', crm_contact_id: null, crm_lead_id: null, confirmed_at: null, erased_at: null }).execute()
    }, OTHER_TENANT)
  })
  afterAll(() => env.dispose())

  it('každá tabulka s daty má tenant_id, vynucenou RLS a politiku podle tenanta', async () => {
    expect(await checkTenantIsolation(env.admin)).toEqual([])
  })

  it('kontrola izolace najde tabulku bez RLS', async () => {
    await env.admin.query('CREATE TABLE audience.bez_rls (tenant_id uuid NOT NULL, x int)')
    try {
      expect((await checkTenantIsolation(env.admin)).map((p) => p.table)).toContain('audience.bez_rls')
    } finally {
      await env.admin.query('DROP TABLE audience.bez_rls')
    }
  })

  it('dotaz bez nastaveného tenanta nevrátí nic a zápis neprojde', async () => {
    const rows = await env.db.selectFrom('audience.subscribers').select('id').execute()
    expect(rows).toEqual([])
    expect(await env.db.selectFrom('tenants.tenants').select('id').execute()).toEqual([])
    await expect(env.db.insertInto('audience.subscribers').values({ tenant_id: TENANT, email: 'c@example.com', email_hash: Buffer.alloc(32, 3), first_name: null, last_name: null, locale: 'cs-CZ', source: 'api', crm_contact_id: null, crm_lead_id: null, confirmed_at: null, erased_at: null }).execute()).rejects.toThrow(/row-level security/)
  })

  it('tenant vidí jen svá data a k datům jiného tenanta se nedostane ani zápisem', async () => {
    const mine = await env.tx((tx) => tx.selectFrom('audience.subscribers').select(['email', 'tenant_id']).execute())
    expect(mine).toEqual([{ email: 'a@example.com', tenant_id: TENANT }])
    const other = await env.tx((tx) => tx.selectFrom('audience.subscribers').select('email').execute(), OTHER_TENANT)
    expect(other).toEqual([{ email: 'b@example.com' }])
    await expect(env.tx((tx) => tx.insertInto('audience.subscribers').values({ tenant_id: OTHER_TENANT, email: 'x@example.com', email_hash: Buffer.alloc(32, 4), first_name: null, last_name: null, locale: 'cs-CZ', source: 'api', crm_contact_id: null, crm_lead_id: null, confirmed_at: null, erased_at: null }).execute())).rejects.toThrow(/row-level security/)
    const updated = await env.tx((tx) => tx.updateTable('audience.subscribers').set({ locale: 'en' }).where('email', '=', 'b@example.com').executeTakeFirst())
    expect(Number(updated.numUpdatedRows)).toBe(0)
    // Ani přepnutí tenanta uvnitř transakce na jiného nedovolí přesunout řádek k cizímu tenantovi.
    await expect(env.tx((tx) => tx.updateTable('audience.subscribers').set({ tenant_id: OTHER_TENANT }).where('email', '=', 'a@example.com').execute())).rejects.toThrow(/row-level security/)
  })

  it('nastavení tenanta platí jen v transakci', async () => {
    await env.tx(async (tx) => {
      expect((await sql<{ t: string }>`SELECT platform.current_tenant() AS t`.execute(tx)).rows[0]!.t).toBe(TENANT)
    })
    expect((await sql<{ t: string | null }>`SELECT platform.current_tenant() AS t`.execute(env.db)).rows[0]!.t).toBeNull()
  })

  it('aplikační role nemá BYPASSRLS ani superuživatele a důkazy a audit jen přidává', async () => {
    const who = (await sql<{ u: string }>`SELECT current_user AS u`.execute(env.db)).rows[0]!.u
    const r = await env.admin.query('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = $1', [who])
    expect(r.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false })
    await expect(env.tx((tx) => tx.updateTable('consent.evidence').set({ locale: 'en' }).execute())).rejects.toThrow(/permission denied/)
    await expect(env.tx((tx) => tx.deleteFrom('audit.log').execute())).rejects.toThrow(/permission denied/)
    await expect(env.tx((tx) => tx.deleteFrom('tenants.tenants').execute())).rejects.toThrow(/permission denied/)
  })

  it('práva nedostane role se superuživatelem nebo BYPASSRLS', async () => {
    await env.admin.query('CREATE ROLE mk_bypass_role NOLOGIN BYPASSRLS')
    try {
      await expect(grantRuntime(env.admin as unknown as pg.ClientBase, 'mk_bypass_role')).rejects.toThrow(/BYPASSRLS/)
    } finally {
      await env.admin.query('DROP ROLE mk_bypass_role')
    }
  })

  it('migrace nesmí vypnout izolaci ani mazat', () => {
    expect(findDestructive('ALTER TABLE x NO FORCE ROW LEVEL SECURITY')).not.toEqual([])
    expect(findDestructive('ALTER TABLE x DISABLE ROW LEVEL SECURITY')).not.toEqual([])
    expect(findDestructive('DROP POLICY tenant_isolation ON x')).not.toEqual([])
    expect(findDestructive('ALTER ROLE x BYPASSRLS')).not.toEqual([])
    expect(findDestructive('-- drop table v komentáři\nCREATE TABLE y (a int)')).toEqual([])
  })
})
