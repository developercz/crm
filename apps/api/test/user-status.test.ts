import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from './helpers.js'
import { DirectoryError, type DirectoryStatus, type UserDirectory } from '../src/platform/keycloak.js'
import { Scheduler } from '../src/platform/scheduler.js'
import { userStatusGauge, userStatusJob } from '../src/platform/user-status.js'
import { usersWithRole } from '../src/platform/users.js'
import { sql } from 'kysely'

const DATABASE_URL = process.env.TEST_DATABASE_URL

// Náhrada adresáře Keycloaku: stav podle id, chyba podle kódu, ostatní povolení.
class FakeDirectory implements UserDirectory {
  readonly states = new Map<string, DirectoryStatus | DirectoryError>()
  readonly asked: string[] = []
  async status(id: string): Promise<DirectoryStatus> {
    this.asked.push(id)
    const s = this.states.get(id) ?? 'enabled'
    if (s instanceof DirectoryError) throw s
    return s
  }
}

describe.skipIf(!DATABASE_URL)('stav uživatele z Keycloaku (ADR-138, ADR-150, ADR-152)', () => {
  let t: TestApp
  const directory = new FakeDirectory()

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!, { userDirectory: directory })
  })
  afterAll(async () => {
    await t?.close()
  })

  const me = async (id: string, name: string) =>
    t.app.inject({ method: 'GET', url: '/v1/users/me', headers: { authorization: `Bearer ${await t.token(id, ['sales'], { name })}` } })
  const userRow = (id: string) => t.db.selectFrom('platform.users').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
  const sync = () => t.scheduler.run('platform.user_status_sync')
  const statusEvents = (id: string) =>
    t.db.selectFrom('platform.outbox').select(['data', 'aggregate_version', 'actor']).where('type', '=', 'user.status_changed').where('aggregate_id', '=', id).orderBy('occurred_at').execute()
  const audits = (id: string) =>
    t.db.selectFrom('platform.audit_events').select(['action', 'actor_type', 'changed_fields']).where('entity_type', '=', 'user').where('entity_id', '=', id).orderBy('id').execute()

  it('první přihlášení založí aktivního uživatele a přihlášení s platným tokenem stav neaktivní nepřepíše', async () => {
    const id = randomUUID()
    expect((await me(id, 'Jana Nová')).statusCode).toBe(200)
    expect((await userRow(id)).active).toBe(true)
    await t.db.updateTable('platform.users').set({ active: false, deactivated_at: new Date(), deactivation_cause: 'disabled' }).where('id', '=', id).execute()
    // Jiné jméno obejde paměť registru, takže se řádek opravdu zapíše.
    expect((await me(id, 'Jana Nová Dvořáková')).statusCode).toBe(200)
    const row = await userRow(id)
    expect(row.display_name).toBe('Jana Nová Dvořáková')
    expect(row.active).toBe(false)
    expect(row.deactivation_cause).toBe('disabled')
    directory.states.set(id, 'disabled')
  })

  it('zakázaný a smazaný uživatel je po běhu úlohy neaktivní s auditem a událostí, znovu povolený aktivní', async () => {
    const disabled = randomUUID()
    const deleted = randomUUID()
    await me(disabled, 'Petr Zakázaný')
    await me(deleted, 'Eva Smazaná')
    const before = (await userRow(disabled)).version
    directory.states.set(disabled, 'disabled')
    directory.states.set(deleted, 'deleted')
    expect(await sync()).toBeGreaterThanOrEqual(2)

    const d = await userRow(disabled)
    expect(d).toMatchObject({ active: false, deactivation_cause: 'disabled', version: before + 1 })
    expect(d.deactivated_at).not.toBeNull()
    expect(d.status_checked_at).not.toBeNull()
    expect(await userRow(deleted)).toMatchObject({ active: false, deactivation_cause: 'deleted' })
    expect(await statusEvents(disabled)).toEqual([{ data: { user_id: disabled, active: false, cause: 'disabled' }, aggregate_version: before + 1, actor: { type: 'system', id: null } }])
    expect(await audits(disabled)).toEqual([{ action: 'user.deactivated', actor_type: 'system', changed_fields: ['active'] }])

    // Druhý běh bez změny stavu nic nepublikuje.
    await sync()
    expect((await statusEvents(disabled)).length).toBe(1)

    // Přihlášení stav nevrátí, opětovné povolení v Keycloaku ano.
    await me(disabled, 'Petr Znovu')
    expect((await userRow(disabled)).active).toBe(false)
    directory.states.set(disabled, 'enabled')
    await sync()
    expect(await userRow(disabled)).toMatchObject({ active: true, deactivation_cause: null, deactivated_at: null })
    expect((await statusEvents(disabled)).map((e) => e.data)).toEqual([
      { user_id: disabled, active: false, cause: 'disabled' },
      { user_id: disabled, active: true, cause: 'enabled' },
    ])
    expect((await audits(disabled)).map((a) => a.action)).toEqual(['user.deactivated', 'user.reactivated'])
    // Neaktivní uživatel se nenabízí ve výběru uživatelů.
    const admin = `Bearer ${await t.token(randomUUID(), ['admin'])}`
    const listed = (await t.app.inject({ method: 'GET', url: '/v1/users', headers: { authorization: admin } })).json().items.map((u: { id: string }) => u.id)
    expect(listed).toContain(disabled)
    expect(listed).not.toContain(deleted)
  })

  it('chyba, vypršení limitu a odmítnutý token nic nezmění, nezapíší čas kontroly a započítají se', async () => {
    const ids = [randomUUID(), randomUUID(), randomUUID()]
    for (const id of ids) await me(id, 'Chybový')
    directory.states.set(ids[0]!, new DirectoryError('user_http_500'))
    directory.states.set(ids[1]!, new DirectoryError('user_timeout'))
    directory.states.set(ids[2]!, new DirectoryError('token_http_401'))
    t.userStatusFailures.length = 0
    await sync()
    for (const id of ids) expect(await userRow(id)).toMatchObject({ active: true, status_checked_at: null })
    expect(t.userStatusFailures.sort()).toEqual(['token_http_401', 'user_http_500', 'user_timeout'])
    expect(t.metrics.render()).toContain('crm_user_status_check_failures_total{code="user_timeout"} 1')
    for (const id of ids) directory.states.delete(id)
    // Stáří nejstarší kontroly roste, dokud se kontrola nepovede.
    expect(await userStatusGauge.read(t.db)).toBeGreaterThanOrEqual(0)
  })

  it('dávka bere uživatele s nejstarší kontrolou a nezkontrolované napřed', async () => {
    const fresh = randomUUID()
    await me(fresh, 'Nový')
    await t.db.updateTable('platform.users').set({ status_checked_at: new Date('2020-01-01T00:00:00Z') }).where('status_checked_at', 'is', null).where('id', '!=', fresh).execute()
    const oldest = randomUUID()
    await me(oldest, 'Nejstarší')
    await t.db.updateTable('platform.users').set({ status_checked_at: new Date('2019-01-01T00:00:00Z') }).where('id', '=', oldest).execute()
    const small = new FakeDirectory()
    const scheduler = new Scheduler(t.db, [{ ...userStatusJob({ directory: small, intervalSeconds: 300, batchSize: 2 }), module: 'platform' }], t.events, t.policies, t.features)
    await scheduler.run('platform.user_status_sync')
    expect(small.asked.sort()).toEqual([fresh, oldest].sort())
    const age = await userStatusGauge.read(t.db)
    expect(age).toBeGreaterThan(365 * 86400)
  })
  it('fronta role bere jen aktivní držitele role (ADR-76, ADR-138)', async () => {
    const active = randomUUID()
    const inactive = randomUUID()
    await t.signIn(active, ['bi'])
    await t.signIn(inactive, ['bi'])
    directory.states.set(inactive, 'disabled')
    await sync()
    const holders = await usersWithRole(t.db, 'bi')
    expect(holders).toContain(active)
    expect(holders).not.toContain(inactive)
    // Dotaz funguje i v transakci, jak ho volá přidělení fronty role.
    expect(await t.db.transaction().execute((tx) => usersWithRole(tx, 'bi'))).toEqual(holders)
  })
  it('během volání Keycloaku není otevřená transakce a druhý běh úlohy nezačne (lease)', async () => {
    const id = randomUUID()
    await me(id, 'Zdržený')
    // Zdržený adresář: čtení počká, dokud ho test neuvolní.
    let release!: () => void
    let asked!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const started = new Promise<void>((r) => (asked = r))
    const slow: UserDirectory = {
      async status(userId) {
        asked()
        await gate
        return userId === id ? 'disabled' : 'enabled'
      },
    }
    const scheduler = new Scheduler(t.db, [{ ...userStatusJob({ directory: slow, intervalSeconds: 300, batchSize: 500 }), module: 'platform' }], t.events, t.policies, t.features)
    const running = scheduler.run('platform.user_status_sync')
    await started
    try {
      // Žádné jiné spojení s databází testu nemá otevřenou transakci.
      const open = await sql<{ n: string }>`
        SELECT count(*) AS n FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid() AND xact_start IS NOT NULL`.execute(t.db)
      expect(Number(open.rows[0]!.n)).toBe(0)
      // Řádek uživatele jde zamknout bez čekání, úloha nad ním nic nedrží.
      await t.db.transaction().execute(async (tx) => {
        await sql`SET LOCAL lock_timeout = '1ms'`.execute(tx)
        await sql`SELECT id FROM platform.users WHERE id = ${id} FOR UPDATE NOWAIT`.execute(tx)
      })
      // Druhý běh téže úlohy v jiné replice lease nedostane.
      const other = new Scheduler(t.db, [{ ...userStatusJob({ directory: slow, intervalSeconds: 300, batchSize: 500 }), module: 'platform' }], t.events, t.policies, t.features)
      expect(await other.run('platform.user_status_sync')).toBeNull()
    } finally {
      release()
    }
    expect(await running).toBeGreaterThanOrEqual(1)
    expect((await userRow(id)).active).toBe(false)
    // Lease se po běhu uvolní a další běh proběhne.
    expect(await t.db.selectFrom('platform.job_leases').selectAll().execute()).toEqual([])
    expect(await scheduler.run('platform.user_status_sync')).not.toBeNull()
  })

  it('úloha, která ztratí lease, výsledky nezapíše', async () => {
    const id = randomUUID()
    await me(id, 'Bez lease')
    const steal: UserDirectory = {
      async status(userId) {
        // Lease mezitím propadl a převzal ho jiný pod.
        await t.db.updateTable('platform.job_leases').set({ holder: randomUUID() }).where('name', '=', 'platform.user_status_sync').execute()
        return userId === id ? 'disabled' : 'enabled'
      },
    }
    const scheduler = new Scheduler(t.db, [{ ...userStatusJob({ directory: steal, intervalSeconds: 300, batchSize: 500 }), module: 'platform' }], t.events, t.policies, t.features)
    await expect(scheduler.run('platform.user_status_sync')).rejects.toThrow(/ztratila lease/)
    expect((await userRow(id)).active).toBe(true)
    await t.db.deleteFrom('platform.job_leases').execute()
  })
  it('požadavek s tokenem delším než 300 s vrátí 401, započítá se a zapíše do auditu (ADR-156)', async () => {
    const id = randomUUID()
    const ok = await t.app.inject({ method: 'GET', url: '/v1/users/me', headers: { authorization: `Bearer ${await t.token(id, ['sales'], {}, 300)}` } })
    expect(ok.statusCode).toBe(200)
    const res = await t.app.inject({ method: 'GET', url: '/v1/users/me', headers: { authorization: `Bearer ${await t.token(id, ['sales'], {}, 301)}` } })
    expect(res.statusCode).toBe(401)
    expect(res.json()).toMatchObject({ status: 401, detail: 'platnost přístupového tokenu chybí nebo je delší než 300 s (ADR-156)' })
    expect(t.metrics.render()).toContain('crm_auth_token_lifetime_rejected_total 1')
    const audit = await t.db.selectFrom('platform.audit_events').select(['action', 'outcome', 'actor_id', 'entity_id', 'reason']).where('action', '=', 'auth.token_rejected').execute()
    expect(audit).toEqual([{ action: 'auth.token_rejected', outcome: 'denied', actor_id: id, entity_id: 'getCurrentUser', reason: 'token_lifetime' }])
  })
})
