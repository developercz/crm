import { appendFileSync } from 'node:fs'
import type { TestEnv } from '../test/helpers.js'

// Pomocné funkce zátěžových testů: percentily z dotazu, vzorkování fronty a doby sběru metrik a výpis výsledků.

export async function percentiles(env: TestEnv, query: string, params: unknown[] = []): Promise<Record<string, number>> {
  const r = await env.admin.query(
    `SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY v) AS p50, percentile_cont(0.95) WITHIN GROUP (ORDER BY v) AS p95,
            percentile_cont(0.99) WITHIN GROUP (ORDER BY v) AS p99, max(v) AS max FROM (${query}) q`,
    params,
  )
  const row = r.rows[0] as Record<string, string | null>
  return Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v === null ? 0 : Math.round(Number(v) * 100) / 100]))
}

// Každých intervalMs délka fronty brány odesílání a doba vykreslení metrik pro Prometheus včetně ukazatelů z databáze.
export function sampler(env: TestEnv, intervalMs: number, query = `SELECT count(*) FILTER (WHERE status = 'queued')::int AS queued, count(*) FILTER (WHERE status = 'sending')::int AS sending FROM delivery.outgoing`) {
  const rows: { t: number; queued: number; sending: number; render_ms: number }[] = []
  const start = Date.now()
  let stop = false
  const loop = (async () => {
    while (!stop) {
      const q = (await env.admin.query(query)).rows[0] as { queued: number; sending: number }
      const r0 = performance.now()
      await env.metrics.render()
      rows.push({ t: Math.round((Date.now() - start) / 1000), queued: q.queued, sending: q.sending, render_ms: Math.round(performance.now() - r0) })
      await new Promise((r) => setTimeout(r, intervalMs))
    }
  })()
  return {
    async stop() {
      stop = true
      await loop
      const renders = rows.map((r) => r.render_ms).sort((a, b) => a - b)
      return {
        vzorku: rows.length,
        sber_metrik_ms: { p50: renders[Math.floor(renders.length / 2)] ?? 0, max: renders.at(-1) ?? 0 },
        nejvetsi_fronta: Math.max(0, ...rows.map((r) => r.queued)),
        prubeh: rows.filter((_, i) => i % Math.max(1, Math.floor(rows.length / 8)) === 0).map((r) => `${r.t}s:${r.queued}`),
      }
    },
  }
}

// Výpis na standardní výstup mimo zachytávání konzole testů a s PERF_REPORT navíc připojení do souboru.
export function report(title: string, data: Record<string, unknown>) {
  const text = `\n### ${title}\n${JSON.stringify(data, null, 2)}\n`
  process.stdout.write(text)
  if (process.env.PERF_REPORT) appendFileSync(process.env.PERF_REPORT, text)
}
