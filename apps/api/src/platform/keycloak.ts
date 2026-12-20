// Stav uživatele v Keycloaku pro úlohu platform.user_status_sync (ADR-138).
// Účet služby má jen roli view-users klienta realm-management a čte jen uživatele podle id.

export type DirectoryStatus = 'enabled' | 'disabled' | 'deleted'

// Adresář uživatelů. V testech se nahrazuje náhradou.
export type UserDirectory = { status(userId: string): Promise<DirectoryStatus> }

// Chyba čtení stavu. Nese jen kód bez těla odpovědi, protože tělo obsahuje osobní údaje uživatele.
// Chyba není stav: úloha kvůli ní nikoho nedeaktivuje.
export class DirectoryError extends Error {
  constructor(readonly code: string) {
    super(`Čtení stavu uživatele z Keycloaku selhalo: ${code}`)
  }
}

export type KeycloakDirectoryOptions = {
  // Základní adresa Keycloaku, například interní adresa služby v clusteru.
  baseUrl: string
  realm: string
  clientId: string
  clientSecret: string
  timeoutMs?: number
  fetch?: typeof fetch
}

const RESERVE_MS = 30_000

// Admin API Keycloaku s grantem client credentials. Token se drží do vypršení s rezervou.
// Odpověď 200 nese enabled, 404 znamená smazaného uživatele. Cokoli jiného je chyba.
export function keycloakDirectory(opts: KeycloakDirectoryOptions): UserDirectory {
  const base = opts.baseUrl.replace(/\/$/, '')
  const realm = encodeURIComponent(opts.realm)
  const http = opts.fetch ?? fetch
  const timeoutMs = opts.timeoutMs ?? 5000
  let token: { value: string; until: number } | null = null

  const call = async (url: string, init: RequestInit, code: string): Promise<Response> => {
    try {
      return await http(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
    } catch (e) {
      throw new DirectoryError((e as Error)?.name === 'TimeoutError' ? `${code}_timeout` : `${code}_network`)
    }
  }

  const accessToken = async (): Promise<string> => {
    if (token && Date.now() < token.until) return token.value
    const res = await call(
      `${base}/realms/${realm}/protocol/openid-connect/token`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'client_credentials', client_id: opts.clientId, client_secret: opts.clientSecret }).toString(),
      },
      'token',
    )
    if (res.status !== 200) {
      await res.body?.cancel()
      throw new DirectoryError(`token_http_${res.status}`)
    }
    const body = (await res.json().catch(() => null)) as { access_token?: unknown; expires_in?: unknown } | null
    if (typeof body?.access_token !== 'string' || typeof body.expires_in !== 'number') throw new DirectoryError('token_invalid_response')
    token = { value: body.access_token, until: Date.now() + Math.max(0, body.expires_in * 1000 - RESERVE_MS) }
    return token.value
  }

  const read = async (userId: string): Promise<Response> =>
    call(`${base}/admin/realms/${realm}/users/${encodeURIComponent(userId)}`, { headers: { authorization: `Bearer ${await accessToken()}` } }, 'user')

  return {
    async status(userId) {
      let res = await read(userId)
      // Token mohl Keycloak zneplatnit dřív, než vypršel. Jeden nový pokus s novým tokenem.
      if (res.status === 401) {
        await res.body?.cancel()
        token = null
        res = await read(userId)
      }
      if (res.status === 404) {
        await res.body?.cancel()
        return 'deleted'
      }
      if (res.status !== 200) {
        await res.body?.cancel()
        throw new DirectoryError(`user_http_${res.status}`)
      }
      const body = (await res.json().catch(() => null)) as { enabled?: unknown } | null
      if (typeof body?.enabled !== 'boolean') throw new DirectoryError('user_invalid_response')
      return body.enabled ? 'enabled' : 'disabled'
    },
  }
}
