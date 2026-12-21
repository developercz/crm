import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL

// Řádky crm_http_requests_total z výstupu metrik jako mapa štítků na hodnotu.
const requests = (t: TestApp) =>
  new Map(
    t.metrics
      .render()
      .split('\n')
      .filter((l) => l.startsWith('crm_http_requests_total{'))
      .map((l) => {
        const [labels, value] = l.slice('crm_http_requests_total'.length).split(' ')
        return [labels!, Number(value)] as const
      }),
  )

// Metrika požadavků je zdroj SLO dostupnosti (docs/provoz/observabilita-slo.md). Musí započítat každou odpověď,
// i chybu vyhozenou výjimkou, a nesmí nést surovou URL.
describe.skipIf(!DATABASE_URL)('metrika požadavků HTTP pro SLO', () => {
  let t: TestApp
  let admin: string
  let sales: string

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    admin = `Bearer ${await t.token(randomUUID(), ['admin'])}`
    sales = `Bearer ${await t.token(randomUUID(), ['sales'])}`
  })
  afterAll(async () => {
    await t?.close()
  })

  it('počítá úspěch, odmítnutí 401 i 404 neexistující trasy pod šablonou operace, ne pod URL', async () => {
    expect((await t.app.inject({ method: 'GET', url: '/v1/tasks', headers: { authorization: sales } })).statusCode).toBe(200)
    expect((await t.app.inject({ method: 'GET', url: '/v1/tasks' })).statusCode).toBe(401)
    expect((await t.app.inject({ method: 'GET', url: '/v1/neni-v-kontraktu/jan.novak@example.cz?q=Novák' })).statusCode).toBe(404)
    const id = randomUUID()
    expect((await t.app.inject({ method: 'GET', url: `/v1/accounts/${id}`, headers: { authorization: sales } })).statusCode).toBe(404)

    const m = requests(t)
    expect(m.get('{operation="listTasks",status="200"}')).toBe(1)
    expect(m.get('{operation="listTasks",status="401",problem="unauthorized"}')).toBe(1)
    expect(m.get('{operation="unmatched",status="404",problem="not-found"}')).toBe(1)
    expect(m.get('{operation="getAccount",status="404",problem="not-found"}')).toBe(1)
    const text = t.metrics.render()
    expect(text).not.toContain(id)
    expect(text).not.toContain('example.cz')
    expect(text).not.toContain('Novák')
    // Histogram latence má řadu pro každou operaci včetně odmítnutých požadavků.
    expect(text).toMatch(/crm_http_request_duration_seconds_count\{operation="listTasks"\} 2/)
  })

  it('503 vypnutého modulu nese typ problému module-disabled, aby ho SLO odlišilo od selhání', async () => {
    const flag = (key: string, enabled: boolean) =>
      t.app.inject({ method: 'PUT', url: `/v1/settings/features/${key}`, headers: { authorization: admin }, payload: { enabled, reason: 'test' } })
    expect((await flag('module.import', false)).statusCode).toBe(200)
    expect((await flag('module.tasks', false)).statusCode).toBe(200)
    expect((await t.app.inject({ method: 'GET', url: '/v1/tasks', headers: { authorization: sales } })).statusCode).toBe(503)
    expect(requests(t).get('{operation="listTasks",status="503",problem="module-disabled"}')).toBe(1)
  })

  it('neočekávaná chyba 500 vyhozená výjimkou se započítá jako internal', async () => {
    // Zničený pool databáze způsobí chybu mimo ProblemError až v obsluze operace.
    await t.db.destroy()
    const res = await t.app.inject({ method: 'GET', url: '/v1/settings/features', headers: { authorization: admin } })
    expect(res.statusCode).toBe(500)
    expect(requests(t).get('{operation="listFeatureFlags",status="500",problem="internal"}')).toBe(1)
  })
})
