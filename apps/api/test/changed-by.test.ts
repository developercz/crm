import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { contract, createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const ADMIN = randomUUID()
const OTHER_ADMIN = randomUUID()

describe.skipIf(!DATABASE_URL)('kdo a kdy naposledy změnil nastavení (ADR-123)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  const req = (method: string, url: string, who: string, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(method !== 'GET' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    auth.admin = `Bearer ${await t.token(ADMIN, ['admin'])}`
    auth.other = `Bearer ${await t.token(OTHER_ADMIN, ['admin'])}`
  })
  afterAll(async () => {
    await t?.close()
  })

  it('vytvoření a změna zapíšou autora a čas u pipeline, číselníku a jazyka', async () => {
    const stages = [
      { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
      { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 20, is_won: true },
      { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 30, is_lost: true },
    ]
    const p = (await req('POST', '/v1/pipelines', 'admin', { name: 'Servis', stages })).json()
    expect(contract.validateSchema('Pipeline', p)).toEqual([])
    expect(p.changed_by).toBe(ADMIN)
    expect(Date.parse(p.changed_at)).not.toBeNaN()
    const replaced = await req('PUT', `/v1/pipelines/${p.id}`, 'other', { name: 'Servis 2', stages: p.stages }, '"1"')
    expect(replaced.statusCode).toBe(200)
    expect(replaced.json().changed_by).toBe(OTHER_ADMIN)

    const code = (await req('POST', '/v1/settings/reason-codes', 'admin', { list: 'deal_loss', code: 'timing', label: 'Načasování' })).json()
    expect(code.changed_by).toBe(ADMIN)
    const edited = (await req('PATCH', '/v1/settings/reason-codes/deal_loss/timing', 'other', { label: 'Termín' }, '"1"')).json()
    expect(edited.changed_by).toBe(OTHER_ADMIN)

    const locale = (await req('POST', '/v1/settings/locales', 'admin', { code: 'de', name: 'Deutsch' })).json()
    expect(contract.validateSchema('Locale', locale)).toEqual([])
    expect(locale.changed_by).toBe(ADMIN)
  })
})
