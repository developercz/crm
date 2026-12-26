import type { Problem } from './types'

// Chyba z API ve tvaru problem+json. Texty jsou už přeložené do jazyka uživatele (ADR-110).
// replayed je odpověď na opakovaný požadavek se stejným Idempotency-Key (hlavička Idempotent-Replayed, ADR-142).
// 404 s tímto příznakem znamená, že změna se provedla, ale záznam už uživatel nemá v rozsahu dat.
// retryAfter je hlavička Retry-After v sekundách u 429 a 503 upstream-throttled (ADR-163), jinak null.
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly problem: Problem,
    readonly replayed = false,
    readonly retryAfter: number | null = null,
  ) {
    super(problem.title)
  }

  get slug(): string {
    return this.problem.type.split('/').pop() ?? ''
  }

  #fieldErrors: Record<string, string> | null = null

  // Chyby polí podle errors[].field pro zobrazení u polí formuláře (UX 8). Pro tutéž chybu vrací vždy stejný objekt.
  // Formulář React Aria bere změnu identity validationErrors jako nové chyby ze serveru a znovu je ukáže, i když je uživatel
  // úpravou pole už smazal. Nový objekt při každém vykreslení by tak po odmítnutí 422 zablokoval opravu a nové odeslání.
  fieldErrors(): Record<string, string> {
    if (this.#fieldErrors) return this.#fieldErrors
    const out: Record<string, string> = {}
    for (const e of this.problem.errors ?? []) if (e.field && e.message && !(e.field in out)) out[e.field] = e.message
    this.#fieldErrors = out
    return out
  }
}

export type Query = Record<string, string | number | boolean | undefined | null>

export type Api = {
  get<T>(path: string, query?: Query): Promise<T>
  // Idempotency-Key drží volající po dobu jednoho pokusu o akci, opakované odeslání tedy nic nezdvojí (UX 9).
  post<T>(path: string, body: unknown, opts: { idempotencyKey: string; ifMatch?: number }): Promise<T>
  patch<T>(path: string, body: unknown, opts: { ifMatch: number }): Promise<T>
  // If-Match chybí jen u prvního nastavení záznamu, který ještě neexistuje, například feature flagu (ADR-137).
  put<T>(path: string, body: unknown, opts: { ifMatch?: number }): Promise<T>
  // Odpověď s revizí z hlavičky ETag u agregátů, které revizi nenesou v těle, například metadata přílohy (ADR-106).
  versioned<T>(method: 'GET' | 'POST', path: string, opts?: { body?: unknown; idempotencyKey?: string; ifMatch?: number }): Promise<{ body: T; etag: number | null }>
  // Nahrání souboru do úložiště předpodepsanou URL s hlavičkami z API. Jde mimo API, bez tokenu (ADR-106).
  upload(url: string, headers: Record<string, string>, file: Blob): Promise<void>
  // Soubor z API, například export reportu (ADR-193). POST bez Idempotency-Key, odpověď je soubor s názvem z hlavičky
  // Content-Disposition, chyba je problem+json jako u ostatních operací.
  download(path: string, body: unknown): Promise<{ blob: Blob; filename: string | null }>
}

// Název souboru z Content-Disposition, přednostně filename* v UTF-8 (RFC 6266).
export function dispositionFilename(value: string | null): string | null {
  if (!value) return null
  const star = /filename\*=UTF-8''([^;]+)/i.exec(value)
  if (star) {
    try {
      return decodeURIComponent(star[1]!.trim())
    } catch {
      return null
    }
  }
  const plain = /filename="([^"]*)"/i.exec(value)
  return plain ? plain[1]! : null
}

// Revize z hlavičky ETag ve tvaru "7".
export function parseEtag(value: string | null): number | null {
  const m = value ? /^(?:W\/)?"(\d+)"$/.exec(value) : null
  return m ? Number(m[1]) : null
}

export type ApiDeps = {
  fetch: typeof fetch
  token(): Promise<string | null>
  // Volá se při 401 po neúspěšném tichém obnovení tokenu.
  unauthorized(): void
  // Čekání před opakováním GET po 429, v testech náhrada časovače.
  sleep?(ms: number): Promise<void>
}

// GET po odpovědi 429 se jednou sám zopakuje, když Retry-After je nejvýš tolik sekund. Zápisy se neopakují (ADR-163).
export const GET_RETRY_MAX_SECONDS = 5

// Retry-After v celých sekundách. Kontrakt ho posílá jako celé číslo nejméně 1, datum HTTP se nepoužívá.
export function retryAfterSeconds(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value.trim())) return null
  return Math.max(1, Number(value))
}

export function createApi(deps: ApiDeps): Api {
  async function request<T>(method: string, path: string, init: { query?: Query; body?: unknown; headers?: Record<string, string> } = {}): Promise<T> {
    return (await requestFull<T>(method, path, init)).body
  }
  async function requestFull<T>(method: string, path: string, init: { query?: Query; body?: unknown; headers?: Record<string, string> } = {}): Promise<{ body: T; etag: number | null }> {
    const url = new URL(path, window.location.origin)
    for (const [k, v] of Object.entries(init.query ?? {})) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v))
    const token = await deps.token()
    const headers: Record<string, string> = { Accept: 'application/json, application/problem+json', ...init.headers }
    if (token) headers.Authorization = `Bearer ${token}`
    if (init.body !== undefined) headers['Content-Type'] = 'application/json'
    const send = () => deps.fetch(url.pathname + url.search, { method, headers, ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) })
    let res = await send()
    if (res.status === 429 && method === 'GET') {
      const wait = retryAfterSeconds(res.headers.get('Retry-After'))
      if (wait !== null && wait <= GET_RETRY_MAX_SECONDS) {
        await res.body?.cancel()
        await (deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(wait * 1000)
        res = await send()
      }
    }
    if (res.status === 401) deps.unauthorized()
    if (!res.ok) {
      const problem = (await res.json().catch(() => ({ type: 'about:blank', title: res.statusText, status: res.status }))) as Problem
      throw new ApiError(res.status, problem, res.headers.get('Idempotent-Replayed') === 'true', retryAfterSeconds(res.headers.get('Retry-After')))
    }
    const etag = parseEtag(res.headers.get('ETag'))
    if (res.status === 204) return { body: undefined as T, etag }
    return { body: (await res.json()) as T, etag }
  }
  return {
    get: (path, query) => request('GET', path, { ...(query ? { query } : {}) }),
    post: (path, body, opts) => request('POST', path, { body, headers: { 'Idempotency-Key': opts.idempotencyKey, ...(opts.ifMatch !== undefined ? { 'If-Match': `"${opts.ifMatch}"` } : {}) } }),
    patch: (path, body, opts) => request('PATCH', path, { body, headers: { 'If-Match': `"${opts.ifMatch}"` } }),
    put: (path, body, opts) => request('PUT', path, { body, headers: opts.ifMatch !== undefined ? { 'If-Match': `"${opts.ifMatch}"` } : {} }),
    versioned: (method, path, opts = {}) =>
      requestFull(method, path, {
        ...(opts.body !== undefined ? { body: opts.body } : {}),
        headers: { ...(opts.idempotencyKey ? { 'Idempotency-Key': opts.idempotencyKey } : {}), ...(opts.ifMatch !== undefined ? { 'If-Match': `"${opts.ifMatch}"` } : {}) },
      }),
    async download(path, body) {
      const token = await deps.token()
      const headers: Record<string, string> = { Accept: '*/*', 'Content-Type': 'application/json' }
      if (token) headers.Authorization = `Bearer ${token}`
      const res = await deps.fetch(path, { method: 'POST', headers, body: JSON.stringify(body) })
      if (res.status === 401) deps.unauthorized()
      if (!res.ok) {
        const problem = (await res.json().catch(() => ({ type: 'about:blank', title: res.statusText, status: res.status }))) as Problem
        throw new ApiError(res.status, problem, false, retryAfterSeconds(res.headers.get('Retry-After')))
      }
      return { blob: await res.blob(), filename: dispositionFilename(res.headers.get('Content-Disposition')) }
    },
    async upload(url, headers, file) {
      const res = await deps.fetch(url, { method: 'PUT', headers, body: file })
      if (!res.ok) throw new ApiError(res.status, { type: 'about:blank', title: res.statusText, status: res.status })
    },
  }
}
