import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { createTestEnv, TENANT, type TestEnv } from './helpers.js'

// Přihlášení přes realm marketing, token nejvýš 5 minut s iat, oprávnění z katalogu a audit odmítnutí (ADR-223, ADR-242).
describe('přihlášení a oprávnění', () => {
  let env: TestEnv
  let api: FastifyInstance
  beforeAll(async () => {
    env = await createTestEnv()
    api = await env.app('api')
  })
  afterAll(() => env.dispose())

  it('bez tokenu 401, s tokenem uživatel, tenant a oprávnění z rolí', async () => {
    expect((await api.inject({ method: 'GET', url: '/v1/me' })).statusCode).toBe(401)
    const res = await api.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${await env.token({ roles: ['analyst', 'neznama'] })}` } })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.tenant.id).toBe(TENANT)
    expect(body.roles).toEqual(['analyst'])
    expect(body.permissions).toContain('mk:subscribers:read')
    expect(body.permissions).not.toContain('mk:forms:write')
  })

  it('token delší než 300 s nebo bez iat odmítne s 401 a započítá', async () => {
    for (const token of [await env.token({ lifetime: 301 }), await env.token({ iat: false })]) {
      const res = await api.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${token}` } })
      expect(res.statusCode).toBe(401)
    }
    expect(await env.metrics.render()).toMatch(/marketing_access_token_rejected_total 2/)
  })

  it('platný token vydavatele bez tenanta v registru je 401', async () => {
    const res = await api.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${await env.token({ issuer: 'https://auth.test/realms/cizi' })}` } })
    expect(res.statusCode).toBe(401)
  })

  it('chybějící oprávnění vrací 403 a zapíše se do auditu bez těla', async () => {
    const res = await api.inject({ method: 'POST', url: '/v1/forms', headers: { authorization: `Bearer ${await env.token({ roles: ['analyst'] })}` }, payload: { name: 'x', locale: 'cs-CZ', purpose_ids: [] } })
    expect(res.statusCode).toBe(403)
    expect(res.headers['content-type']).toMatch(/application\/problem\+json/)
    const audit = await env.tx((tx) => tx.selectFrom('audit.log').selectAll().where('action', '=', 'permission.denied').execute())
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({ entity_id: 'createForm', outcome: 'denied', changed_fields: ['mk:forms:write'] })
  })

  it('role crm_integration čte jen stav souhlasu podle záznamu CRM', async () => {
    const token = await env.token({ roles: ['crm_integration'] })
    // Záznam, který Marketing nezná, je 404, CRM pak ukáže, že souhlas neeviduje (docs/integrace/marketing-souhlas.md).
    expect((await api.inject({ method: 'GET', url: '/v1/subscribers/by-crm-ref/contact/0c000000-0000-4000-8000-000000000001/consents', headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(404)
    expect((await api.inject({ method: 'GET', url: '/v1/subscribers', headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(403)
  })

  it('validace parametrů z kontraktu vrací 422 s přeloženými texty', async () => {
    const res = await api.inject({ method: 'GET', url: '/v1/subscribers?limit=0', headers: { authorization: `Bearer ${await env.token()}` } })
    expect(res.statusCode).toBe(422)
    expect(res.headers['content-language']).toBe('cs-CZ')
    expect(res.json().errors[0].message).toBe('Hodnota musí být aspoň 1.')
  })
})
