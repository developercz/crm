import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { claimBatch, enqueue, QueueWorker, storeInbox } from '../src/platform/queue.js'
import { policyReader } from '../src/platform/policies.js'
import type { TenantTx } from '../src/platform/db.js'
import { contract, createTestEnv, TENANT, type TestEnv } from './helpers.js'

// Výběr dávky fronty s lease přes SKIP LOCKED (ADR-135). Dávka nesmí překročit limit, dva pracovníci si položky
// nepřekryjí a zamčené zůstanou jen vrácené řádky, a to při každém plánu, který Postgres smí zvolit.
// Plán, ve kterém je výběr s LIMIT a SKIP LOCKED vnitřní stranou vnořené smyčky bez materializace, se v testu vynutí
// nastavením plánovače v transakci. Postgres ho volí sám podle statistik, test ho jen dělá deterministickým.
async function rescanPlan(tx: TenantTx) {
  for (const name of ['enable_hashjoin', 'enable_mergejoin', 'enable_material', 'enable_hashagg', 'enable_sort']) {
    await sql`SELECT set_config(${name}, 'off', true)`.execute(tx)
  }
}

type Table = 'platform.outbox' | 'platform.inbox'

describe('výběr dávky fronty', () => {
  let env: TestEnv
  beforeAll(async () => {
    env = await createTestEnv()
  })
  afterAll(() => env.dispose())
  afterEach(async () => {
    await env.admin.query('DELETE FROM platform.outbox')
    await env.admin.query('DELETE FROM platform.inbox')
  })

  // Položky se zakládají od nejstarší, takže sekvenční čtení cílové tabulky jde ve stejném pořadí jako ORDER BY výběru.
  async function seed(table: Table, n: number): Promise<string[]> {
    const start = Date.now() - 60_000
    const ids: string[] = []
    for (let i = 0; i < n; i++) {
      const id = await env.tx(async (tx) => {
        if (table === 'platform.outbox') return enqueue(tx, 'test.item', { i }, { availableAt: new Date(start + i * 10) })
        const r = await storeInbox(tx, 'crm', `evt-${i}`, 'test.item', { i })
        await sql`UPDATE platform.inbox SET available_at = ${new Date(start + i * 10)} WHERE id = ${r.id}`.execute(tx)
        return r.id!
      })
      ids.push(id)
    }
    return ids
  }

  // Kolik čekajících řádků jde právě zamknout z jiného spojení. Správce obchází RLS, vidí tedy celou tabulku.
  async function lockable(table: Table): Promise<number> {
    await env.admin.query('BEGIN')
    try {
      const r = await env.admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM (SELECT id FROM ${table} WHERE status = 'pending' FOR UPDATE SKIP LOCKED) s`)
      return r.rows[0]!.n
    } finally {
      await env.admin.query('ROLLBACK')
    }
  }

  for (const table of ['platform.outbox', 'platform.inbox'] as const) {
    it(`${table}: dávka má nejvýš limit položek, nejstarší, a zamkne jen je i při opakovaném vyhodnocení výběru`, async () => {
      const ids = await seed(table, 30)
      const claimed = await env.tx(async (tx) => {
        await rescanPlan(tx)
        const rows = await claimBatch(tx, table, 5)
        // Transakce výběru ještě běží. Ostatní pracovníci musí mít k dispozici všechno kromě vrácené dávky.
        expect(await lockable(table)).toBe(30 - rows.length)
        return rows
      })
      expect(claimed).toHaveLength(5)
      expect(claimed.map((r) => r.id).sort()).toEqual(ids.slice(0, 5).sort())
      expect(claimed.every((r) => r.attempts === 1)).toBe(true)
      const leased = await env.admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE lease_until IS NOT NULL OR attempts > 0`)
      expect(leased.rows[0]!.n).toBe(5)
    })
  }

  it('dva souběžní pracovníci dostanou oddělené dávky v limitu a zamčené zůstanou jen jejich položky', async () => {
    const ids = await seed('platform.outbox', 30)
    let releaseA!: () => void
    const holdA = new Promise<void>((r) => (releaseA = r))
    let claimedA!: () => void
    const aClaimed = new Promise<void>((r) => (claimedA = r))
    const a = env.tx(async (tx) => {
      await rescanPlan(tx)
      const rows = await claimBatch(tx, 'platform.outbox', 10)
      claimedA()
      await holdA
      return rows
    })
    await aClaimed
    let free = -1
    let b: Awaited<ReturnType<typeof claimBatch>> = []
    try {
      b = await env.tx(async (tx) => {
        await rescanPlan(tx)
        const rows = await claimBatch(tx, 'platform.outbox', 10)
        // Obě transakce běží. Volné musí zůstat všechno kromě obou vrácených dávek.
        free = await lockable('platform.outbox')
        return rows
      })
    } finally {
      releaseA()
    }
    const rowsA = await a
    expect(free).toBe(30 - rowsA.length - b.length)
    expect(rowsA).toHaveLength(10)
    expect(b).toHaveLength(10)
    const idsA = new Set(rowsA.map((r) => r.id))
    expect(b.some((r) => idsA.has(r.id))).toBe(false)
    expect([...idsA, ...b.map((r) => r.id)].sort()).toEqual(ids.slice(0, 20).sort())
    expect(await lockable('platform.outbox')).toBe(30)
  })

  it('souběžní pracovníci zpracují každou položku právě jednou a průchod nepřekročí dávku', async () => {
    const ids = await seed('platform.outbox', 70)
    const seen: string[] = []
    const handler = async (item: { tenantId: string; id: string }) => {
      expect(item.tenantId).toBe(TENANT)
      seen.push(item.id)
      await new Promise((r) => setTimeout(r, 1))
      return 'done' as const
    }
    const policies = policyReader(contract)
    const workers = [0, 1, 2].map(() => new QueueWorker(env.db, policies, new Map([['test.item', handler]]), new Map(), null))
    const passes: number[] = []
    for (let round = 0; round < 10 && seen.length < ids.length; round++) {
      passes.push(...(await Promise.all(workers.map((w) => w.runOnce()))))
    }
    expect(Math.max(...passes)).toBeLessThanOrEqual(20)
    expect(seen).toHaveLength(ids.length)
    expect(new Set(seen).size).toBe(ids.length)
    const rest = await env.admin.query<{ status: string; attempts: number; n: number }>(`SELECT status, attempts, count(*)::int AS n FROM platform.outbox GROUP BY status, attempts`)
    expect(rest.rows).toEqual([{ status: 'done', attempts: 1, n: 70 }])
  })
})
