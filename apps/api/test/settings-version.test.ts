import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import pg from 'pg'
import { SETTINGS_CHANNEL, readSettingsVersion, settingsChanged, type SettingsNotice } from '../src/platform/settings-version.js'
import { createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL

describe.skipIf(!DATABASE_URL)('čítač verze nastavení a pg_notify (ADR-136)', () => {
  let t: TestApp
  let admin: string
  let listener: pg.Client
  const notices: SettingsNotice[] = []

  const req = (method: string, url: string, payload?: object, ifMatch?: string) =>
    t.app.inject({ method: method as 'PUT', url, headers: { authorization: admin, ...(ifMatch ? { 'if-match': ifMatch } : {}) }, ...(payload ? { payload } : {}) })

  // Notifikace přijde asynchronně po commitu. Čeká se na konkrétní počet, ne pevnou dobu.
  const waitFor = async (count: number) => {
    const deadline = Date.now() + 5000
    while (notices.length < count && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
    return notices.length
  }

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    admin = `Bearer ${await t.token(randomUUID(), ['admin'])}`
    listener = new pg.Client({ connectionString: t.databaseUrl })
    await listener.connect()
    listener.on('notification', (n) => {
      if (n.channel === SETTINGS_CHANNEL) notices.push(JSON.parse(n.payload!))
    })
    await listener.query(`LISTEN ${SETTINGS_CHANNEL}`)
  })
  afterAll(async () => {
    await listener?.end()
    await t?.close()
  })

  it('změna v transakci zvýší čítač a po commitu pošle notifikaci jen s verzí a oblastí', async () => {
    const before = await readSettingsVersion(t.db)
    const version = await t.db.transaction().execute((tx) => settingsChanged(tx, 'flags'))
    expect(BigInt(version)).toBe(BigInt(before) + 1n)
    expect(await waitFor(notices.length + 1)).toBeGreaterThan(0)
    expect(notices.at(-1)).toEqual({ version, scope: 'flags' })
    expect(Object.keys(notices.at(-1)!).sort()).toEqual(['scope', 'version'])
  })

  it('rollback notifikaci nepošle a čítač nezmění', async () => {
    const before = await readSettingsVersion(t.db)
    const count = notices.length
    await expect(
      t.db.transaction().execute(async (tx) => {
        await settingsChanged(tx, 'policies')
        throw new Error('zrušeno')
      }),
    ).rejects.toThrow('zrušeno')
    // Kontrolní notifikace po rollbacku ověří, že mezitím žádná jiná nepřišla.
    const marker = await t.db.transaction().execute((tx) => settingsChanged(tx, 'flags'))
    await waitFor(count + 1)
    expect(notices.slice(count)).toEqual([{ version: marker, scope: 'flags' }])
    expect(BigInt(marker)).toBe(BigInt(before) + 1n)
  })

  it('změna politik přes API oznámí oblast policies', async () => {
    const count = notices.length
    const current = await req('GET', '/v1/settings/policies')
    const res = await req('PATCH', '/v1/settings/policies', { values: { deal_level_discount: 'forbidden' }, reason: 'test' }, current.headers.etag as string)
    expect(res.statusCode).toBe(200)
    await waitFor(count + 1)
    expect(notices.slice(count).map((n) => n.scope)).toEqual(['policies'])
  })

  it('změna oprávnění role přes API oznámí oblast permissions, beze změny nic', async () => {
    const roles = (await req('GET', '/v1/settings/roles')).json().items
    const bi = roles.find((r: { role: string }) => r.role === 'bi')
    const count = notices.length
    const res = await req('PUT', '/v1/settings/roles/bi', { permissions: bi.permissions.filter((p: string) => p !== 'crm:accounts:read'), reason: 'test' }, `"${bi.version}"`)
    expect(res.statusCode).toBe(200)
    await waitFor(count + 1)
    expect(notices.slice(count).map((n) => n.scope)).toEqual(['permissions'])
    const current = await req('GET', '/v1/settings/policies')
    const same = await req('PATCH', '/v1/settings/policies', { values: { deal_level_discount: 'forbidden' }, reason: 'beze změny' }, current.headers.etag as string)
    expect(same.statusCode).toBe(200)
    const marker = await t.db.transaction().execute((tx) => settingsChanged(tx, 'flags'))
    await waitFor(count + 2)
    expect(notices.slice(count + 1)).toEqual([{ version: marker, scope: 'flags' }])
  })
})
