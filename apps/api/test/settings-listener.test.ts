import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import pg from 'pg'
import { sql } from 'kysely'
import { SettingsListener } from '../src/platform/settings-listener.js'
import { settingsChanged } from '../src/platform/settings-version.js'
import { Metrics } from '../src/platform/metrics.js'
import { createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL

// Čeká na splnění podmínky nejdéle do limitu, aby test nezávisel na pevném čekání.
async function until(cond: () => boolean, ms = 5000) {
  const deadline = Date.now() + ms
  while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
  return cond()
}

describe.skipIf(!DATABASE_URL)('posluchač změn nastavení (ADR-136)', () => {
  let t: TestApp
  let listener: SettingsListener | null = null
  let metrics: Metrics
  let invalidations = 0
  const target = { invalidate: () => void (invalidations += 1) }

  const start = async (opts: ConstructorParameters<typeof SettingsListener>[1] = {}) => {
    metrics = new Metrics()
    invalidations = 0
    listener = new SettingsListener(t.databaseUrl, { metrics, ...opts }).register(target)
    await listener.start()
    return listener
  }
  const metric = (name: string) => metrics.render().split('\n').find((l) => l.startsWith(name + ' ') || l.startsWith(name + '{'))
  const terminate = async () => {
    const admin = new pg.Client({ connectionString: t.ownerDatabaseUrl })
    await admin.connect()
    const r = await admin.query(`SELECT pg_terminate_backend(pid) AS ok FROM pg_stat_activity WHERE application_name = 'crm-settings-listener' AND datname = current_database()`)
    await admin.end()
    return r.rowCount
  }

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
  })
  afterEach(async () => {
    await listener?.stop()
    listener = null
  })
  afterAll(async () => {
    await t?.close()
  })

  it('po připojení zahodí cache a hlásí stav připojení', async () => {
    const l = await start()
    expect(l.connected).toBe(true)
    expect(invalidations).toBe(1)
    expect(metric('crm_settings_listener_connected')).toBe('crm_settings_listener_connected 1')
    expect(metric('crm_settings_cache_invalidations_total')).toBe('crm_settings_cache_invalidations_total{reason="connect"} 1')
  })

  it('potvrzená změna zahodí cache, rollback ne', async () => {
    await start()
    await t.db.transaction().execute((tx) => settingsChanged(tx, 'permissions'))
    expect(await until(() => invalidations === 2)).toBe(true)
    await t.db
      .transaction()
      .execute(async (tx) => {
        await settingsChanged(tx, 'permissions')
        throw new Error('zrušeno')
      })
      .catch(() => {})
    await t.db.transaction().execute((tx) => settingsChanged(tx, 'policies'))
    expect(await until(() => invalidations === 3)).toBe(true)
    expect(metric('crm_settings_cache_invalidations_total{reason="notify"}')).toBe('crm_settings_cache_invalidations_total{reason="notify"} 2')
  })

  it('po ukončení spojení serverem se připojí znovu a cache zahodí hned, i změnu z doby výpadku', async () => {
    const l = await start()
    expect(await terminate()).toBe(1)
    expect(await until(() => !l.connected)).toBe(true)
    expect(metric('crm_settings_listener_connected')).toBe('crm_settings_listener_connected 0')
    const before = invalidations
    // Změna během výpadku. Notifikace se posluchači nedoručí, cache zahodí nové připojení.
    await t.db.transaction().execute((tx) => settingsChanged(tx, 'permissions'))
    expect(await until(() => l.connected)).toBe(true)
    expect(invalidations).toBe(before + 1)
    expect(metric('crm_settings_listener_reconnects_total')).toBe('crm_settings_listener_reconnects_total 1')
    expect(metric('crm_settings_cache_invalidations_total')).toBe('crm_settings_cache_invalidations_total{reason="connect"} 2')
  })

  it('kontrolní dotaz zachytí ztracenou notifikaci', async () => {
    await start({ checkSeconds: 1 })
    // Čítač se zvýší bez pg_notify, jako by se notifikace ztratila.
    await sql`UPDATE platform.settings_version SET version = version + 1 WHERE id = 1`.execute(t.db)
    expect(await until(() => invalidations === 2, 3000)).toBe(true)
    expect(metric('crm_settings_cache_invalidations_total{reason="check"}')).toBe('crm_settings_cache_invalidations_total{reason="check"} 1')
  })

  it('kontrolní dotaz bez odpovědi vede k novému připojení', async () => {
    const l = await start({ checkSeconds: 1, queryTimeoutMs: 300 })
    // Zámek řádku tabulky zablokuje čtení posluchače jako polootevřené spojení.
    const blocker = new pg.Client({ connectionString: t.ownerDatabaseUrl })
    await blocker.connect()
    await blocker.query('BEGIN')
    await blocker.query('LOCK TABLE platform.settings_version IN ACCESS EXCLUSIVE MODE')
    try {
      expect(await until(() => !l.connected, 3000)).toBe(true)
    } finally {
      await blocker.query('ROLLBACK')
      await blocker.end()
    }
    expect(await until(() => l.connected, 5000)).toBe(true)
    expect(metric('crm_settings_listener_reconnects_total')).toBe('crm_settings_listener_reconnects_total 1')
  })

  it('po zastavení se znovu nepřipojí', async () => {
    const l = await start()
    await l.stop()
    expect(l.connected).toBe(false)
    expect(await terminate()).toBe(0)
    await t.db.transaction().execute((tx) => settingsChanged(tx, 'flags'))
    await new Promise((r) => setTimeout(r, 700))
    expect(invalidations).toBe(1)
    expect(l.connected).toBe(false)
  })
})
