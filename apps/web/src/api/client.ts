import type { Problem } from './types'

// Chyba z API ve tvaru problem+json. Texty jsou už přeložené do jazyka uživatele (ADR-110).
// replayed je odpověď na opakovaný požadavek se stejným Idempotency-Key (hlavička Idempotent-Replayed, ADR-142).
// 404 s tímto příznakem znamená, že změna se provedla, ale záznam už uživatel nemá v rozsahu dat.
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly problem: Problem,
    readonly replayed = false,
  ) {
    super(problem.title)
  }

  get slug(): string {
    return this.problem.type.split('/').pop() ?? ''
  }

  // Chyby polí podle errors[].field pro zobrazení u polí formuláře (UX 8).
  fieldErrors(): Record<string, string> {
    const out: Record<string, string> = {}
    for (const e of this.problem.errors ?? []) if (e.field && e.message && !(e.field in out)) out[e.field] = e.message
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
    const res = await deps.fetch(url.pathname + url.search, { method, headers, ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) })
    if (res.status === 401) deps.unauthorized()
    if (!res.ok) {
      const problem = (await res.json().catch(() => ({ type: 'about:blank', title: res.statusText, status: res.status }))) as Problem
      throw new ApiError(res.status, problem, res.headers.get('Idempotent-Replayed') === 'true')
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
    async upload(url, headers, file) {
      const res = await deps.fetch(url, { method: 'PUT', headers, body: file })
      if (!res.ok) throw new ApiError(res.status, { type: 'about:blank', title: res.statusText, status: res.status })
    },
  }
}
