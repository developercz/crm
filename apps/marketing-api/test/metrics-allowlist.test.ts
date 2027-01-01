import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ALLOWED_LABELS, labelValue, MAX_SERIES, Metrics } from '../src/platform/metrics.js'
import { ALLOWED_ORIGIN, createTestEnv, ROOT, seedForm, solvePow, TENANT, type TestEnv } from './helpers.js'

// Povolený seznam štítků metrik, omezená kardinalita a metriky bez osobních údajů (ADR-161, ADR-321).
const DOC = resolve(ROOT, 'docs/marketing/provoz/observabilita.md')

type Series = { name: string; labels: Record<string, string> }

// Řady výstupu pro Prometheus bez komentářů. Přípony histogramu se vrací k názvu metriky a štítek le se vynechá.
function parse(text: string): Series[] {
  const out: Series[] = []
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue
    const m = /^([a-z_:][a-z0-9_:]*)(?:\{(.*)\})? \S+$/.exec(line)
    if (!m) throw new Error(`Neplatný řádek metrik: ${line}`)
    const labels: Record<string, string> = {}
    for (const p of (m[2] ?? '').match(/[a-z_]+="(?:[^"\\]|\\.)*"/g) ?? []) {
      const i = p.indexOf('=')
      labels[p.slice(0, i)] = p.slice(i + 2, -1)
    }
    delete labels.le
    out.push({ name: m[1]!.replace(/_(bucket|sum|count)$/, ''), labels })
  }
  return out
}

// Tabulka metrik v dokumentaci: | `název` | typ | štítky | popis |
function documented(): Map<string, { type: string; labels: string[] }> {
  const out = new Map<string, { type: string; labels: string[] }>()
  for (const line of readFileSync(DOC, 'utf8').split('\n')) {
    const m = /^\| `(marketing_[a-z0-9_]+)` \| (counter|gauge|histogram) \| ([^|]*) \|/.exec(line)
    if (!m) continue
    out.set(m[1]!, { type: m[2]!, labels: m[3]!.trim() === 'žádné' ? [] : m[3]!.split(',').map((l) => l.trim().replace(/`/g, '')) })
  }
  return out
}

describe('povolený seznam štítků metrik', () => {
  let env: TestEnv
  beforeAll(async () => {
    env = await createTestEnv()
  })
  afterAll(() => env.dispose())

  it('každá metrika má prefix, příponu podle typu a štítky jen z povoleného seznamu', () => {
    for (const m of env.metrics.catalog()) {
      expect(m.name).toMatch(/^marketing_[a-z0-9_]+$/)
      if (m.type === 'counter') expect(m.name).toMatch(/_total$/)
      if (m.type === 'histogram') expect(m.name).toMatch(/_seconds$/)
      for (const l of m.labels) expect(ALLOWED_LABELS).toContain(l)
    }
  })

  it('katalog metrik odpovídá dokumentaci provozu včetně typu a štítků', () => {
    const doc = documented()
    const catalog = env.metrics.catalog()
    expect([...doc.keys()].sort()).toEqual(catalog.map((m) => m.name))
    for (const m of catalog) expect({ name: m.name, type: doc.get(m.name)!.type, labels: [...doc.get(m.name)!.labels].sort() }).toEqual({ name: m.name, type: m.type, labels: [...m.labels].sort() })
  })

  it('štítek mimo deklaraci je chyba a neznámý klíč štítku metrika nepřijme', () => {
    const m = new Metrics()
    expect(() => m.messagesSent.inc({ kind: 'x.y', stream: 'bulk' })).toThrow(/štítky/)
    expect(() => m.messagesSent.inc({ kind: 'x.y', stream: 'bulk', outcome: 'sent', email: 'a' })).toThrow(/štítky/)
    expect(() => m.gauge({ name: 'marketing_x', help: 'x', labels: ['subscriber_id'], read: async () => [] })).toThrow(/povoleném seznamu/)
    expect(() => m.gauge({ name: 'jina_metrika', help: 'x', labels: [], read: async () => [] })).toThrow(/prefix/)
  })

  it('hodnota štítku, která vypadá jako osobní údaj nebo identifikátor, se nahradí hodnotou invalid', () => {
    for (const bad of ['jan.novak@example.cz', '7e000000-0000-4000-8000-000000000001', '192.168.1.10', '2001:db8::1', 'https://www.example.com/a?b=c', 'Jan Novák', '', 'x'.repeat(65)]) expect(labelValue(bad)).toBe('invalid')
    for (const ok of ['sent', 'campaigns.message', 'submitForm', '5xx', '429', 'SendingPausedException', 'DatabaseError:23505']) expect(labelValue(ok)).toBe(ok)
  })

  it('počet řad metriky má strop a další kombinace se sečtou do řady overflow', async () => {
    const m = new Metrics()
    for (let i = 0; i < MAX_SERIES + 50; i++) m.jobRuns.inc({ job: `job_${i}`, outcome: 'success' })
    const series = parse(await m.render()).filter((s) => s.name === 'marketing_job_runs_total')
    expect(series.length).toBe(MAX_SERIES + 1)
    expect(series).toContainEqual({ name: 'marketing_job_runs_total', labels: { job: 'overflow', outcome: 'overflow' } })
  })

  it('po provozu s přihlášením, odesláním a odhlášením nenese žádná řada adresu, token, IP ani id a štítky odpovídají katalogu', async () => {
    const pub = await env.app('public')
    const form = await seedForm(env)
    await env.tx((tx) => tx.insertInto('settings.policies').values([{ tenant_id: TENANT, key: 'form_min_fill_seconds', value: '0', changed_by: null }, { tenant_id: TENANT, key: 'form_pow_difficulty', value: '8', changed_by: null }]).execute())
    const c = (await pub.inject({ method: 'GET', url: `/v1/public/forms/${form.formKey}/challenge`, headers: { origin: ALLOWED_ORIGIN } })).json()
    await pub.inject({ method: 'POST', url: `/v1/public/forms/${form.formKey}/submissions`, headers: { origin: ALLOWED_ORIGIN, 'content-type': 'application/json' }, payload: { email: 'soukrome.metriky@example.com', purposes: ['newsletter'], token: c.token, pow: solvePow(c.token, c.pow_difficulty) } })
    await env.drain()
    expect(env.transport.sent.length).toBe(1)
    const unsub = env.keys.sign(TENANT, { k: 'unsub', s: '00000000-0000-4000-8000-000000000000' })
    await pub.inject({ method: 'POST', url: `/v1/public/unsubscribe?token=${encodeURIComponent(unsub)}`, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'List-Unsubscribe=One-Click' })
    await env.metrics.loop('delivery.dispatch', async () => 1)

    const text = await env.metrics.render()
    for (const secret of ['soukrome.metriky', 'example.com', unsub, form.formKey, TENANT, '127.0.0.1']) expect(text).not.toContain(secret)
    expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/)
    expect(text).not.toContain('"invalid"')
    expect(text).not.toContain('marketing_metrics_read_errors_total{')
    const catalog = new Map(env.metrics.catalog().map((m) => [m.name, m.labels]))
    const series = parse(text)
    for (const s of series) {
      expect(catalog.has(s.name), s.name).toBe(true)
      expect(Object.keys(s.labels).sort(), s.name).toEqual([...catalog.get(s.name)!].sort())
    }
    // Zpoždění brány odesílání a ukazatele z databáze jsou po odeslání vidět.
    expect(text).toMatch(/marketing_delivery_send_delay_seconds_count\{stream="transactional"\} 1/)
    expect(text).toMatch(/marketing_queue_pending\{queue="outbox"\} \d+/)
    expect(text).toMatch(/marketing_db_rls_problems\{kind="table"\} 0/)
    expect(text).toMatch(/marketing_db_rls_problems\{kind="role"\} 0/)
    expect(text).toMatch(/marketing_sequence_steps_due\{measure="oldest_seconds"\} 0/)
    expect(text).toMatch(/marketing_worker_loop_last_success_timestamp_seconds\{loop="delivery.dispatch"\} \d+/)
  })

  it('selhání čtení ukazatele nezastaví sběr a zvýší čítač chyb čtení', async () => {
    const m = new Metrics()
    m.gauge({ name: 'marketing_test_gauge', help: 'test', labels: [], read: async () => Promise.reject(new Error('databáze nedostupná')) })
    const text = await m.render()
    expect(text).toContain('marketing_metrics_read_errors_total{metric="marketing_test_gauge"} 1')
    expect(text).not.toContain('databáze nedostupná')
  })
})
