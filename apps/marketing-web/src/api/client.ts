import type { components } from './schema'

// Klient API Marketingu. Typy dat jsou vygenerované z kontraktu, ručně se nepíšou (CLAUDE.md, ADR-111).
export type Schemas = components['schemas']
export type Problem = Schemas['Problem']

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly problem: Problem,
  ) {
    super(problem.title)
  }

  #fields: Record<string, string> | null = null
  // Chyby polí pro zobrazení u polí formuláře. Pro tutéž chybu vždy stejný objekt, aby React Aria chyby neukazovala znovu.
  fieldErrors(): Record<string, string> {
    if (this.#fields) return this.#fields
    const out: Record<string, string> = {}
    for (const e of this.problem.errors ?? []) if (!(e.field in out)) out[e.field] = e.message
    this.#fields = out
    return out
  }
}

export type Query = Record<string, string | number | undefined | null>

export type Api = {
  get<T>(path: string, query?: Query): Promise<T>
  // If-Match u akcí nad verzovaným záznamem, například schválení žádosti o výmaz.
  post<T>(path: string, body: unknown, opts?: { ifMatch?: number }): Promise<T>
  patch<T>(path: string, body: unknown, opts: { ifMatch: number }): Promise<T>
  put<T>(path: string, body: unknown, opts: { ifMatch: number }): Promise<T>
  delete(path: string): Promise<void>
}

export type ApiDeps = { fetch: typeof fetch; token(): Promise<string | null>; unauthorized(): void }

export function createApi(deps: ApiDeps): Api {
  const request = async <T>(method: string, path: string, opts: { body?: unknown; query?: Query; ifMatch?: number } = {}): Promise<T> => {
    const q = new URLSearchParams()
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined && v !== null && v !== '') q.set(k, String(v))
    const token = await deps.token()
    const res = await deps.fetch(`${path}${q.size ? `?${q}` : ''}`, {
      method,
      headers: {
        Accept: 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(opts.ifMatch !== undefined ? { 'If-Match': `"${opts.ifMatch}"` } : {}),
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    })
    if (res.status === 401) deps.unauthorized()
    if (!res.ok) {
      const problem = (await res.json().catch(() => ({ type: 'about:blank', title: res.statusText, status: res.status }))) as Problem
      throw new ApiError(res.status, problem)
    }
    return (res.status === 204 ? undefined : await res.json()) as T
  }
  return {
    get: (path, query) => request('GET', path, { query: query ?? {} }),
    post: (path, body, opts) => request('POST', path, { body, ...(opts?.ifMatch !== undefined ? { ifMatch: opts.ifMatch } : {}) }),
    patch: (path, body, opts) => request('PATCH', path, { body, ifMatch: opts.ifMatch }),
    put: (path, body, opts) => request('PUT', path, { body, ifMatch: opts.ifMatch }),
    delete: (path) => request('DELETE', path),
  }
}
