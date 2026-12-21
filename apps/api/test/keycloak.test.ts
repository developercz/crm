import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DirectoryError, keycloakDirectory } from '../src/platform/keycloak.js'
import { loadConfig } from '../src/platform/config.js'
import { createAuthenticator, TokenLifetimeRejected } from '../src/platform/auth.js'
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose'

const ENABLED = '11111111-1111-4111-8111-111111111111'
const DISABLED = '22222222-2222-4222-8222-222222222222'
const DELETED = '33333333-3333-4333-8333-333333333333'
const BROKEN = '44444444-4444-4444-8444-444444444444'
const SLOW = '55555555-5555-4555-8555-555555555555'
const REVOKED = '66666666-6666-4666-8666-666666666666'

const readBody = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    let data = ''
    req.on('data', (c) => (data += c))
    req.on('end', () => resolve(data))
  })

// Lokální náhrada Admin API Keycloaku (ADR-138). Odpovědi nesou osobní údaje, které se nesmí dostat do chyb.
describe('klient Admin API Keycloaku (ADR-138)', () => {
  let server: Server
  let base: string
  const tokenRequests: URLSearchParams[] = []
  let tokenStatus = 200
  let issued = 0
  let revokeNext = false

  beforeAll(async () => {
    server = createServer(async (req, res) => {
      const url = req.url ?? ''
      if (req.method === 'POST' && url === '/realms/crm/protocol/openid-connect/token') {
        tokenRequests.push(new URLSearchParams(await readBody(req)))
        if (tokenStatus !== 200) {
          res.writeHead(tokenStatus, { 'content-type': 'application/json' }).end('{"error":"unauthorized_client","detail":"tajne"}')
          return
        }
        issued++
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ access_token: `t${issued}`, expires_in: 300 }))
        return
      }
      const m = /^\/admin\/realms\/crm\/users\/(.+)$/.exec(url)
      if (req.method === 'GET' && m) {
        const id = m[1]
        if (id === REVOKED && revokeNext && req.headers.authorization === 'Bearer t1') {
          revokeNext = false
          res.writeHead(401).end()
          return
        }
        if (id === DELETED) return void res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"User not found"}')
        if (id === BROKEN) return void res.writeHead(500, { 'content-type': 'text/plain' }).end('chyba pro jana.novakova@example.cz')
        if (id === SLOW) return void setTimeout(() => res.writeHead(200).end('{}'), 500)
        const enabled = id !== DISABLED
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id, username: 'jana', email: 'jana.novakova@example.cz', firstName: 'Jana', enabled }))
        return
      }
      res.writeHead(400).end()
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  })
  afterAll(async () => {
    await new Promise((r) => server.close(r))
  })

  const directory = (timeoutMs = 2000) => keycloakDirectory({ baseUrl: base, realm: 'crm', clientId: 'crm-user-status', clientSecret: 's3cret', timeoutMs })
  const failure = async (p: Promise<unknown>) => {
    const e = await p.then(
      () => null,
      (err: unknown) => err,
    )
    expect(e).toBeInstanceOf(DirectoryError)
    return e as DirectoryError
  }

  it('získá token grantem client credentials, uloží ho a mapuje 200 a 404 na stav', async () => {
    const d = directory()
    const before = tokenRequests.length
    expect(await d.status(ENABLED)).toBe('enabled')
    expect(await d.status(DISABLED)).toBe('disabled')
    expect(await d.status(DELETED)).toBe('deleted')
    expect(tokenRequests.length - before).toBe(1)
    const form = tokenRequests.at(-1)!
    expect(Object.fromEntries(form)).toEqual({ grant_type: 'client_credentials', client_id: 'crm-user-status', client_secret: 's3cret' })
  })

  it('jiná odpověď je chyba s kódem a bez těla odpovědi', async () => {
    const e = await failure(directory().status(BROKEN))
    expect(e.code).toBe('user_http_500')
    expect(e.message).not.toContain('example.cz')
  })

  it('odmítnutý token je chyba, ne stav, a tělo odpovědi do chyby nepatří', async () => {
    tokenStatus = 401
    try {
      const e = await failure(directory().status(ENABLED))
      expect(e.code).toBe('token_http_401')
      expect(e.message).not.toContain('tajne')
    } finally {
      tokenStatus = 200
    }
  })

  it('vypršení časového limitu je chyba', async () => {
    expect((await failure(directory(100).status(SLOW))).code).toBe('user_timeout')
  })

  it('nedostupný Keycloak je chyba', async () => {
    const d = keycloakDirectory({ baseUrl: 'http://127.0.0.1:1', realm: 'crm', clientId: 'x', clientSecret: 'y', timeoutMs: 1000 })
    expect((await failure(d.status(ENABLED))).code).toBe('token_network')
  })

  it('token zneplatněný před vypršením obnoví jedním novým pokusem', async () => {
    issued = 0
    const d = directory()
    revokeNext = true
    expect(await d.status(REVOKED)).toBe('enabled')
    expect(issued).toBe(2)
  })
})

describe('konfigurace synchronizace stavu uživatelů (ADR-138)', () => {
  const base = { DATABASE_URL: 'x', OIDC_ISSUER: 'https://auth.example.cz/realms/crm', OIDC_AUDIENCE: 'a', S3_BUCKET: 'b', ERASURE_JOURNAL_S3_BUCKET: 'j', ERASURE_JOURNAL_S3_ACCESS_KEY_ID: 'jk', ERASURE_JOURNAL_S3_SECRET_ACCESS_KEY: 'js', INBOUND_HOST: 'i.example', QUOTA_BACKEND: 'local' }

  it('bez klienta účtu služby aplikace nenastartuje, vypnout jde jen výslovně', () => {
    expect(() => loadConfig(base)).toThrow(/KEYCLOAK_SYNC_CLIENT_ID/)
    expect(() => loadConfig({ ...base, KEYCLOAK_SYNC_CLIENT_ID: 'crm-user-status' })).toThrow(/KEYCLOAK_SYNC_CLIENT_SECRET/)
    expect(() => loadConfig({ ...base, USER_STATUS_SYNC: 'off' })).toThrow(/USER_STATUS_SYNC/)
    expect(loadConfig({ ...base, USER_STATUS_SYNC: 'disabled' }).userStatusSync).toEqual({ enabled: false })
  })

  it('adresu a realm odvodí z OIDC_ISSUER a KEYCLOAK_URL je přepíše', () => {
    const env = { ...base, KEYCLOAK_SYNC_CLIENT_ID: 'crm-user-status', KEYCLOAK_SYNC_CLIENT_SECRET: 's' }
    expect(loadConfig(env).userStatusSync).toEqual({
      enabled: true,
      baseUrl: 'https://auth.example.cz',
      realm: 'crm',
      clientId: 'crm-user-status',
      clientSecret: 's',
      intervalSeconds: 300,
      batchSize: 50,
      timeoutMs: 5000,
    })
    expect(loadConfig({ ...env, KEYCLOAK_URL: 'https://keycloak.keycloak.svc:8443/' })).toMatchObject({ userStatusSync: { baseUrl: 'https://keycloak.keycloak.svc:8443', realm: 'crm' } })
    expect(() => loadConfig({ ...env, OIDC_ISSUER: 'https://auth.example.cz' })).toThrow(/KEYCLOAK_URL/)
  })
})

describe('platnost přístupového tokenu (ADR-152, ADR-156)', () => {
  it('token na 300 s projde, 301 s, bez iat a bez exp vrátí 401, limit nad 300 s nejde nastavit', async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256')
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k', alg: 'RS256' }
    const authenticate = createAuthenticator({ issuer: 'https://auth.test/realms/crm', audience: 'crm-api', jwks: createLocalJWKSet({ keys: [jwk] }) })
    const now = Math.floor(Date.now() / 1000)
    const token = (times: { iat?: number; exp?: number }) => {
      const t = new SignJWT({ realm_access: { roles: ['sales'] } })
        .setProtectedHeader({ alg: 'RS256', kid: 'k' })
        .setSubject('11111111-1111-4111-8111-111111111111')
        .setIssuer('https://auth.test/realms/crm')
        .setAudience('crm-api')
      if (times.iat !== undefined) t.setIssuedAt(times.iat)
      if (times.exp !== undefined) t.setExpirationTime(times.exp)
      return t.sign(privateKey)
    }
    const rejected = async (jwt: string) => {
      const e = await authenticate(`Bearer ${jwt}`).then(
        () => null,
        (err: unknown) => err,
      )
      expect(e).toBeInstanceOf(TokenLifetimeRejected)
      expect((e as TokenLifetimeRejected).status).toBe(401)
      expect((e as TokenLifetimeRejected).subject).toBe('11111111-1111-4111-8111-111111111111')
    }
    expect((await authenticate(`Bearer ${await token({ iat: now, exp: now + 300 })}`)).roles).toEqual(['sales'])
    await rejected(await token({ iat: now, exp: now + 301 }))
    await rejected(await token({ exp: now + 300 }))
    await rejected(await token({ iat: now }))
    // Kratší limit z konfigurace platí, delší než 300 s nejde.
    const short = createAuthenticator({ issuer: 'https://auth.test/realms/crm', audience: 'crm-api', jwks: createLocalJWKSet({ keys: [jwk] }), maxLifetimeSeconds: 120 })
    await expect(short(`Bearer ${await token({ iat: now, exp: now + 300 })}`)).rejects.toBeInstanceOf(TokenLifetimeRejected)
    expect(() => createAuthenticator({ issuer: 'x', audience: 'y', jwks: createLocalJWKSet({ keys: [jwk] }), maxLifetimeSeconds: 301 })).toThrow(/ADR-156/)
  })

  it('konfigurace ACCESS_TOKEN_MAX_SECONDS nad 300 zastaví start', () => {
    const env = { DATABASE_URL: 'x', OIDC_ISSUER: 'https://auth.example.cz/realms/crm', OIDC_AUDIENCE: 'a', S3_BUCKET: 'b', ERASURE_JOURNAL_S3_BUCKET: 'j', ERASURE_JOURNAL_S3_ACCESS_KEY_ID: 'jk', ERASURE_JOURNAL_S3_SECRET_ACCESS_KEY: 'js', INBOUND_HOST: 'i.example', USER_STATUS_SYNC: 'disabled', QUOTA_BACKEND: 'local' }
    expect(loadConfig(env).accessTokenMaxSeconds).toBe(300)
    expect(loadConfig({ ...env, ACCESS_TOKEN_MAX_SECONDS: '300' }).accessTokenMaxSeconds).toBe(300)
    expect(loadConfig({ ...env, ACCESS_TOKEN_MAX_SECONDS: '120' }).accessTokenMaxSeconds).toBe(120)
    expect(() => loadConfig({ ...env, ACCESS_TOKEN_MAX_SECONDS: '301' })).toThrow(/ACCESS_TOKEN_MAX_SECONDS/)
    expect(() => loadConfig({ ...env, ACCESS_TOKEN_MAX_SECONDS: '0' })).toThrow(/ACCESS_TOKEN_MAX_SECONDS/)
  })
})
