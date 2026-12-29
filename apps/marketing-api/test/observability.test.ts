import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildManagement } from '../src/platform/metrics.js'
import { ALLOWED_ORIGIN, createTestEnv, seedForm, solvePow, TENANT, type TestEnv } from './helpers.js'

// Sondy a metriky na portu 9000 mimo API, logy a metriky bez osobních údajů (ADR-103, ADR-161).
describe('observabilita', () => {
  let env: TestEnv
  beforeAll(async () => {
    env = await createTestEnv()
  })
  afterAll(() => env.dispose())

  it('sondy a metriky běží mimo API a připravenost hlídá databázi', async () => {
    let ready = true
    const m = await buildManagement(env.metrics, async () => ready)
    expect((await m.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200)
    expect((await m.inject({ method: 'GET', url: '/readyz' })).statusCode).toBe(200)
    ready = false
    expect((await m.inject({ method: 'GET', url: '/readyz' })).statusCode).toBe(503)
    const metrics = await m.inject({ method: 'GET', url: '/metrics' })
    expect(metrics.headers['content-type']).toMatch(/text\/plain/)
    await m.close()
  })

  it('přihlášení k odběru nezanechá adresu, token ani IP v logu ani v metrikách', async () => {
    const lines: string[] = []
    const pub = await env.app('public', { logStream: { write: (l) => void lines.push(l) } })
    const form = await seedForm(env)
    await env.tx((tx) => tx.insertInto('settings.policies').values([{ tenant_id: TENANT, key: 'form_min_fill_seconds', value: '0', changed_by: null }, { tenant_id: TENANT, key: 'form_pow_difficulty', value: '8', changed_by: null }]).execute())
    const c = (await pub.inject({ method: 'GET', url: `/v1/public/forms/${form.formKey}/challenge`, headers: { origin: ALLOWED_ORIGIN } })).json()
    await pub.inject({ method: 'POST', url: `/v1/public/forms/${form.formKey}/submissions`, headers: { origin: ALLOWED_ORIGIN, 'content-type': 'application/json' }, payload: { email: 'soukrome@example.com', purposes: ['newsletter'], token: c.token, pow: solvePow(c.token, c.pow_difficulty) } })
    const unsub = env.keys.sign(TENANT, { k: 'unsub', s: '00000000-0000-4000-8000-000000000000' })
    await pub.inject({ method: 'POST', url: `/v1/public/unsubscribe?token=${encodeURIComponent(unsub)}`, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'List-Unsubscribe=One-Click' })
    const log = lines.join('\n')
    expect(lines.length).toBeGreaterThan(0)
    expect(log).not.toContain('soukrome')
    expect(log).not.toContain(unsub)
    expect(log).not.toContain(form.formKey)
    expect(log).not.toContain('127.0.0.1')
    const metrics = await env.metrics.render()
    expect(metrics).not.toContain('soukrome')
    expect(metrics).not.toContain(TENANT)
    expect(metrics).toMatch(/marketing_http_requests_total\{operation="submitForm",process="public",status="202"\} 1/)
  })
})
