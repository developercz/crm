import { describe, expect, it } from 'vitest'
import { LocalQuota, ValkeyQuota } from '../src/platform/quota.js'

const url = process.env.TEST_REDIS_URL

// Kvóty veřejných operací ve Valkey a lokální bucket při výpadku (ADR-163 bod 4, plán oddíl 14).
describe('kvóty', () => {
  it('lokální bucket doplňuje tokeny v čase', async () => {
    let now = 0
    const q = new LocalQuota(() => now)
    expect((await q.take('k', 2, 60)).allowed).toBe(true)
    expect((await q.take('k', 2, 60)).allowed).toBe(true)
    const denied = await q.take('k', 2, 60)
    expect(denied).toEqual({ allowed: false, retryAfterSeconds: 1 })
    now += 1000
    expect((await q.take('k', 2, 60)).allowed).toBe(true)
  })

  it('Valkey rozhoduje atomicky a sdílí bucket mezi instancemi', async () => {
    if (!url) throw new Error('Test kvót potřebuje TEST_REDIS_URL na Valkey')
    const fallbacks: unknown[] = []
    const a = new ValkeyQuota({ url, onFallback: (e) => fallbacks.push(e) })
    const b = new ValkeyQuota({ url, onFallback: (e) => fallbacks.push(e) })
    await new Promise((r) => setTimeout(r, 200))
    const key = `test:${Math.random()}`
    const results = await Promise.all([a.take(key, 3, 3), b.take(key, 3, 3), a.take(key, 3, 3), b.take(key, 3, 3)])
    expect(results.filter((r) => r.allowed)).toHaveLength(3)
    expect(results.find((r) => !r.allowed)!.retryAfterSeconds).toBeGreaterThan(0)
    expect(fallbacks).toEqual([])
    await a.close()
    await b.close()
  })

  it('nedostupný Valkey přepne na lokální bucket a nahlásí to', async () => {
    const fallbacks: unknown[] = []
    const q = new ValkeyQuota({ url: 'redis://127.0.0.1:1', onFallback: (e) => fallbacks.push(e) })
    const r = await q.take('x', 1, 60)
    expect(r.allowed).toBe(true)
    expect((await q.take('x', 1, 60)).allowed).toBe(false)
    expect(fallbacks.length).toBeGreaterThan(0)
    await q.close()
  })
})
