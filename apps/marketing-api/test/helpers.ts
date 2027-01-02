import { randomBytes, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import pg from 'pg'
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose'
import { loadShippedMessages } from '@crm/i18n-runtime/node'
import { signedHeaders } from '@crm/standard-webhooks'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.js'
import { createAuthenticator } from '../src/platform/auth.js'
import { parseTenantSecrets } from '../src/platform/config.js'
import { loadContract, type RouteProcess } from '../src/platform/contract.js'
import { TenantKeys } from '../src/platform/crypto.js'
import { createDb, withTenant, type Db, type TenantTx } from '../src/platform/db.js'
import { createLocalization } from '../src/platform/i18n.js'
import { journalValidators, Journals, type JournalName, type JournalReader, type JournalWriter } from '../src/platform/journal.js'
import { Metrics } from '../src/platform/metrics.js'
import { migrate, readMigrations } from '../src/platform/migrate.js'
import { policyReader } from '../src/platform/policies.js'
import { LocalQuota, type QuotaBackend } from '../src/platform/quota.js'
import { QueueWorker, Scheduler } from '../src/platform/queue.js'
import { createModules, MODULE_IDS, type Registry } from '../src/modules/index.js'
import { MemoryTransport, type EmailTransport } from '../src/modules/delivery/transport.js'
import { SendRates } from '../src/modules/delivery/rates.js'
import { registerGauges } from '../src/platform/observability.js'
import { FakeCrm } from './fake-crm.js'
import type { CrmClient } from '../src/modules/crm_connector/client.js'

export const ROOT = resolve(import.meta.dirname, '../../..')
export const CONTRACT_PATH = resolve(ROOT, 'docs/marketing/api/marketing-openapi-v0.8.yaml')
export const MIGRATIONS_DIR = resolve(import.meta.dirname, '../migrations')
export const MESSAGES_DIR = resolve(ROOT, 'i18n/marketing')
export const JOURNAL_SCHEMA_DIR = resolve(ROOT, 'docs/marketing/provoz/schemas')
export const TENANT = '7e000000-0000-4000-8000-000000000001'
export const OTHER_TENANT = '7e000000-0000-4000-8000-000000000002'
export const ISSUER = 'https://auth.test/realms/marketing'
export const PUBLIC_BASE = 'https://forms.test'
export const ALLOWED_ORIGIN = 'https://www.example.com'

export const contract = loadContract(CONTRACT_PATH)
export const messages = loadShippedMessages(MESSAGES_DIR, 'cs-CZ')

export function adminUrl(): string {
  const url = process.env.TEST_DATABASE_URL
  if (!url) throw new Error('Testy Marketingu potřebují TEST_DATABASE_URL na Postgres 16')
  return url
}

// Deník v paměti jako náhrada bucketu jen pro zápis. failNext simuluje nedostupné úložiště.
export class MemoryJournal implements JournalWriter, JournalReader {
  readonly objects = new Map<string, Buffer>()
  failNext = false
  async put(key: string, body: Buffer) {
    if (this.failNext) {
      this.failNext = false
      throw new Error('úložiště nedostupné')
    }
    if (this.objects.has(key)) throw new Error('položka už existuje')
    this.objects.set(key, body)
  }
  async *list(prefix: string, startAfter: string) {
    for (const k of [...this.objects.keys()].sort()) if (k.startsWith(prefix) && k > startAfter) yield k
  }
  async get(key: string) {
    return this.objects.get(key)!
  }
  entries<T = Record<string, unknown>>(): T[] {
    return [...this.objects.keys()].sort().map((k) => JSON.parse(this.objects.get(k)!.toString('utf8')) as T)
  }
}

export type TestEnv = {
  db: Db
  admin: pg.Client
  registry: Registry
  keys: TenantKeys
  journals: Record<JournalName, MemoryJournal>
  transport: MemoryTransport
  crm: FakeCrm
  metrics: Metrics
  quota: QuotaBackend
  app(process: RouteProcess, opts?: { logStream?: { write(line: string): void } }): Promise<FastifyInstance>
  token(opts?: { roles?: string[]; sub?: string; lifetime?: number; iat?: boolean; issuer?: string; email?: string | null; emailVerified?: boolean }): Promise<string>
  worker(): QueueWorker
  scheduler(): Scheduler
  drain(): Promise<number>
  tx<T>(fn: (tx: TenantTx) => Promise<T>, tenant?: string): Promise<T>
  crmWebhook(body: unknown, opts?: { id?: string; secret?: string; timestamp?: number }): { headers: Record<string, string>; payload: string }
  crmSecret: string
  providerSecret: string
  dispose(): Promise<void>
}

const b64 = () => randomBytes(32).toString('base64')

// Vlastní databáze a role aplikace na každý soubor testů. Migrace běží pod správcem, aplikace pod rolí bez práv ke schématu
// a bez BYPASSRLS jako v produkci (ADR-131, ADR-229).
// Volby pro zátěžový test (perf/): skutečný klient CRM přes HTTP, nastavení dispečera a pool databáze.
export async function createTestEnv(opts: { quota?: QuotaBackend; transport?: EmailTransport; rates?: SendRates; crmClient?: CrmClient; dispatch?: { concurrency?: number; budgetMs?: number; batch?: number }; poolMax?: number } = {}): Promise<TestEnv> {
  const name = `mk_test_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const role = `mk_rt_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const password = randomUUID()
  const root = new pg.Client({ connectionString: adminUrl() })
  await root.connect()
  await root.query(`CREATE DATABASE ${name}`)
  await root.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS`)
  await root.end()
  const dbAdminUrl = new URL(adminUrl())
  dbAdminUrl.pathname = `/${name}`
  await migrate(dbAdminUrl.toString(), readMigrations(MIGRATIONS_DIR, MODULE_IDS), 'test', role)
  const admin = new pg.Client({ connectionString: dbAdminUrl.toString() })
  await admin.connect()
  await admin.query(`INSERT INTO tenants.identities (tenant_id, issuer) VALUES ($1, $2)`, [TENANT, ISSUER])
  await admin.query(`INSERT INTO tenants.tenants (id, key, name) VALUES ($1, 'druhy', 'Druhý tenant')`, [OTHER_TENANT])
  await admin.query(`INSERT INTO tenants.identities (tenant_id, issuer) VALUES ($1, $2)`, [OTHER_TENANT, 'https://auth.test/realms/druhy'])
  const appUrl = new URL(dbAdminUrl.toString())
  appUrl.username = role
  appUrl.password = password
  const { db, pool } = createDb(appUrl.toString(), { max: opts.poolMax ?? 10 })

  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' }] })
  const secrets = parseTenantSecrets({ [TENANT]: { link_keys: [b64()], email_hash_key: b64() }, [OTHER_TENANT]: { link_keys: [b64()], email_hash_key: b64() } })
  const keys = new TenantKeys(secrets)
  const journals = { consent: new MemoryJournal(), erasure: new MemoryJournal() }
  const metrics = new Metrics()
  const transport = new MemoryTransport()
  const crm = new FakeCrm()
  const quota = opts.quota ?? new LocalQuota()
  const crmSecret = `whsec_${b64()}`
  const providerSecret = `whsec_${b64()}`
  const localization = createLocalization(messages)
  const policies = policyReader(contract)
  const registry = createModules({
    db,
    contract,
    policies,
    localization,
    keys,
    journals: new Journals(journals, journalValidators(JOURNAL_SCHEMA_DIR), (journal, outcome) => metrics.journalWrites.inc({ journal, outcome })),
    quota,
    metrics,
    transport: opts.transport ?? transport,
    publicBaseUrl: PUBLIC_BASE,
    senders: new Map([[TENANT, { transactional: 'Novinky <potvrzeni@info.example.cz>', bulk: 'Novinky <novinky@news.example.cz>' }]]),
    providerWebhookSecrets: new Map([[TENANT, [providerSecret]]]),
    crm: new Map([[TENANT, { client: opts.crmClient ?? crm, webhookSecrets: [crmSecret] }]]),
    rates: opts.rates ?? new SendRates(),
    ...(opts.dispatch ? { dispatch: opts.dispatch } : {}),
  })
  registerGauges(metrics, { db, pool, poolMax: opts.poolMax ?? 10, valkey: [] }, registry.modules, { database: true })
  const authenticate = createAuthenticator({ issuer: ISSUER, audience: 'marketing-api', roles: contract.roles, jwks })
  const apps: FastifyInstance[] = []
  const worker = () =>
    new QueueWorker(db, policies, new Map(registry.modules.flatMap((m) => Object.entries(m.outboxHandlers ?? {}))), new Map(registry.modules.flatMap((m) => Object.entries(m.inboxHandlers ?? {}))), metrics)
  return {
    db,
    admin,
    registry,
    keys,
    journals,
    transport,
    crm,
    metrics,
    quota,
    crmSecret,
    providerSecret,
    async app(process, o = {}) {
      const app = await buildApp({ process, contract, db, modules: registry.modules, localization, metrics, logLevel: 'info', logStream: o.logStream ?? { write: () => {} }, ...(process === 'api' ? { authenticate } : {}) })
      apps.push(app)
      return app
    },
    async token(o = {}) {
      const now = Math.floor(Date.now() / 1000)
      const email = o.email === undefined ? 'marie.marketingova@example.cz' : o.email
      const jwt = new SignJWT({ realm_access: { roles: o.roles ?? ['admin'] }, name: 'Testovací uživatel', azp: 'marketing-web', ...(email ? { email, email_verified: o.emailVerified ?? true } : {}) })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setSubject(o.sub ?? '0b000000-0000-4000-8000-000000000001')
        .setIssuer(o.issuer ?? ISSUER)
        .setAudience('marketing-api')
        .setExpirationTime(now + (o.lifetime ?? 300))
      if (o.iat !== false) jwt.setIssuedAt(now)
      return jwt.sign(privateKey)
    },
    worker,
    scheduler: () => new Scheduler(db, registry.modules.flatMap((m) => m.jobs ?? []), metrics),
    async drain() {
      const w = worker()
      let total = 0
      // Inbox a outbox a dispečer brány odesílání (ADR-276), dokud je co dělat.
      for (let i = 0; i < 10; i++) {
        const n = (await w.runOnce()) + (await registry.dispatchOnce(5000))
        total += n
        if (!n) break
      }
      return total
    },
    tx: (fn, tenant = TENANT) => withTenant(db, tenant, fn),
    crmWebhook(body, o = {}) {
      const payload = JSON.stringify(body)
      return { payload, headers: { 'content-type': 'application/json', ...signedHeaders([o.secret ?? crmSecret], o.id ?? `msg_${randomUUID()}`, o.timestamp ?? Math.floor(Date.now() / 1000), payload) } }
    },
    async dispose() {
      for (const a of apps) await a.close()
      await db.destroy()
      await admin.end()
      const c = new pg.Client({ connectionString: adminUrl() })
      await c.connect()
      for (let i = 0; i < 100; i++) {
        const open = await c.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [name])
        if (open.rows[0].n === 0) break
        await new Promise((r) => setTimeout(r, 20))
      }
      await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
      await c.query(`DROP ROLE IF EXISTS ${role}`)
      await c.end()
    },
  }
}

// Účel a formulář pro testy formulářů a souhlasů.
export async function seedForm(env: TestEnv, opts: { origins?: string[]; allowWithoutScript?: boolean; exemption?: boolean } = {}) {
  return env.tx(async (tx) => {
    const purpose = await tx.insertInto('consent.purposes').values({ tenant_id: TENANT, key: 'newsletter', type: 'marketing', legal_basis: 'consent' }).returning('id').executeTakeFirstOrThrow()
    await tx.insertInto('consent.purpose_versions').values({ tenant_id: TENANT, purpose_id: purpose.id, version: 1, texts: JSON.stringify({ 'cs-CZ': { label: 'Newsletter', description: 'Novinky jednou měsíčně' } }), created_by: null }).execute()
    const tracking = await tx.insertInto('consent.purposes').values({ tenant_id: TENANT, key: 'tracking', type: 'tracking', legal_basis: 'consent' }).returning('id').executeTakeFirstOrThrow()
    await tx.insertInto('consent.purpose_versions').values({ tenant_id: TENANT, purpose_id: tracking.id, version: 1, texts: JSON.stringify({ 'cs-CZ': { label: 'Měření', description: 'Měření otevření a kliků' } }), created_by: null }).execute()
    let offers: { id: string } | null = null
    if (opts.exemption) {
      offers = await tx.insertInto('consent.purposes').values({ tenant_id: TENANT, key: 'offers', type: 'marketing', legal_basis: 'customer_exemption' }).returning('id').executeTakeFirstOrThrow()
      await tx.insertInto('consent.purpose_versions').values({ tenant_id: TENANT, purpose_id: offers.id, version: 1, texts: JSON.stringify({ 'cs-CZ': { label: 'Nabídky', description: 'Nabídky pro zákazníky' } }), created_by: null }).execute()
    }
    for (const o of opts.origins ?? [ALLOWED_ORIGIN]) await tx.insertInto('settings.allowed_origins').values({ tenant_id: TENANT, origin: o, created_by: null, removed_at: null }).execute()
    const form = await tx
      .insertInto('forms.forms')
      .values({ tenant_id: TENANT, name: 'Patička webu', locale: 'cs-CZ', purpose_ids: [purpose.id, tracking.id], fields: ['first_name'], allowed_origins: opts.origins ?? [ALLOWED_ORIGIN], allow_without_script: opts.allowWithoutScript ?? true, created_by: null })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { purposeId: purpose.id, trackingId: tracking.id, offersId: offers?.id ?? null, formId: form.id, formKey: env.keys.formKey(TENANT, form.id) }
  })
}

// Řešení výpočetní výzvy pro test, stejný algoritmus jako skript formuláře.
export function solvePow(token: string, difficulty: number): string {
  for (let n = 0; ; n++) if (powValidLocal(token, String(n), difficulty)) return String(n)
}

import { powValid as powValidLocal } from '../src/platform/crypto.js'
