import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL

describe.skipIf(!DATABASE_URL)('stav uživatele z Keycloaku (ADR-138, ADR-150, ADR-152)', () => {
  let t: TestApp

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
  })
  afterAll(async () => {
    await t?.close()
  })

  const me = async (id: string, name: string) =>
    t.app.inject({ method: 'GET', url: '/v1/users/me', headers: { authorization: `Bearer ${await t.token(id, ['sales'], { name })}` } })
  const userRow = (id: string) => t.db.selectFrom('platform.users').selectAll().where('id', '=', id).executeTakeFirstOrThrow()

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
  })
})
