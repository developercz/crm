import { createServer, connect, type Server, type Socket } from 'node:net'
import { RedisQuotaStore, type RedisQuotaOptions } from '../src/platform/quota.js'

// Redis (Valkey) pro testy kvót (ADR-163). Testy, které ho potřebují, bez TEST_REDIS_URL selžou, nepřeskočí se
// (zadání kvót 3.11). V CI je to servisní kontejner Valkey se stejným digestem jako v compose.yaml.
export function redisUrl(): string {
  const url = process.env.TEST_REDIS_URL
  if (!url) throw new Error('Testy kvót potřebují TEST_REDIS_URL na Valkey (docker compose up -d)')
  return url
}

const stores: RedisQuotaStore[] = []
export function testStore(opts: Partial<RedisQuotaOptions> = {}): RedisQuotaStore {
  const s = new RedisQuotaStore({ url: redisUrl(), ...opts })
  stores.push(s)
  return s
}
export async function closeStores() {
  for (const s of stores.splice(0)) await s.close()
}

// Počká, až Redis kvót odpoví, aby test nezačal dřív, než se klient připojí.
export async function ready(store: RedisQuotaStore, key: string) {
  for (let i = 0; i < 100; i++) {
    if (await store.take([{ key, capacity: 1000, perSecond: 1000 }], 1)) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error('Redis kvót neodpovídá')
}

// Proxy TCP před Redisem, kterou test umí odpojit a znovu zapnout. Simuluje výpadek a obnovení Redisu
// bez zásahu do sdíleného serveru, který používají ostatní testy.
export async function redisProxy(): Promise<{ url: string; down(): Promise<void>; up(): Promise<void>; close(): Promise<void> }> {
  const target = new URL(redisUrl())
  const sockets = new Set<Socket>()
  let server: Server | null = null
  let port = 0
  const listen = () =>
    new Promise<void>((resolve) => {
      server = createServer((client) => {
        const upstream = connect(Number(target.port || 6379), target.hostname)
        sockets.add(client).add(upstream)
        const drop = () => {
          client.destroy()
          upstream.destroy()
          sockets.delete(client)
          sockets.delete(upstream)
        }
        client.on('error', drop).on('close', drop)
        upstream.on('error', drop).on('close', drop)
        client.pipe(upstream).pipe(client)
      })
      server.listen(port, '127.0.0.1', () => {
        port = (server!.address() as { port: number }).port
        resolve()
      })
    })
  const stop = () =>
    new Promise<void>((resolve) => {
      for (const s of sockets) s.destroy()
      sockets.clear()
      if (!server) return resolve()
      server.close(() => resolve())
      server = null
    })
  await listen()
  const url = new URL(redisUrl())
  url.hostname = '127.0.0.1'
  url.port = String(port)
  return { url: url.toString(), down: stop, up: listen, close: stop }
}
