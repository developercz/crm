import type { Problem } from './types'

// Chyba z API ve tvaru problem+json. Texty jsou už přeložené do jazyka uživatele (ADR-110).
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly problem: Problem,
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
  put<T>(path: string, body: unknown, opts: { ifMatch: number }): Promise<T>
}

export type ApiDeps = {
  fetch: typeof fetch
  token(): Promise<string | null>
  // Volá se při 401 po neúspěšném tichém obnovení tokenu.
  unauthorized(): void
}

export function createApi(deps: ApiDeps): Api {
  async function request<T>(method: string, path: string, init: { query?: Query; body?: unknown; headers?: Record<string, string> } = {}): Promise<T> {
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
      throw new ApiError(res.status, problem)
    }
    if (res.status === 204) return undefined as T
    return (await res.json()) as T
  }
  return {
    get: (path, query) => request('GET', path, { ...(query ? { query } : {}) }),
    post: (path, body, opts) => request('POST', path, { body, headers: { 'Idempotency-Key': opts.idempotencyKey, ...(opts.ifMatch !== undefined ? { 'If-Match': `"${opts.ifMatch}"` } : {}) } }),
    patch: (path, body, opts) => request('PATCH', path, { body, headers: { 'If-Match': `"${opts.ifMatch}"` } }),
    put: (path, body, opts) => request('PUT', path, { body, headers: { 'If-Match': `"${opts.ifMatch}"` } }),
  }
}
