import { describe, expect, it, vi } from 'vitest'
import { ApiError, createApi } from '../src/api/client'

describe('klient API', () => {
  it('posílá token, Idempotency-Key a If-Match a chybu vrací jako ApiError s chybami polí', async () => {
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') {
        return new Response(JSON.stringify({ type: 'https://crm.example.cz/problems/validation', title: 'Neplatný požadavek', status: 422, errors: [{ field: 'name', message: 'povinné pole' }] }), { status: 422, headers: { 'Content-Type': 'application/problem+json' } })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })
    const unauthorized = vi.fn()
    const api = createApi({ fetch: fetch as unknown as typeof globalThis.fetch, token: async () => 'tok', unauthorized })
    await api.get('/v1/accounts', { q: 'alfa', cursor: null, limit: 50 })
    expect(fetch.mock.calls[0]![0]).toBe('/v1/accounts?q=alfa&limit=50')
    expect((fetch.mock.calls[0]![1]!.headers as Record<string, string>).Authorization).toBe('Bearer tok')
    await api.post('/v1/accounts', { name: 'A' }, { idempotencyKey: 'k1' })
    expect((fetch.mock.calls[1]![1]!.headers as Record<string, string>)['Idempotency-Key']).toBe('k1')
    const err = await api.patch('/v1/accounts/1', { name: '' }, { ifMatch: 3 }).catch((e: unknown) => e)
    expect((fetch.mock.calls[2]![1]!.headers as Record<string, string>)['If-Match']).toBe('"3"')
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).slug).toBe('validation')
    expect((err as ApiError).fieldErrors()).toEqual({ name: 'povinné pole' })
    // Stejný objekt pro tutéž chybu, aby formulář po opravě pole chybu ze serveru znovu neukázal.
    expect((err as ApiError).fieldErrors()).toBe((err as ApiError).fieldErrors())
    expect(unauthorized).not.toHaveBeenCalled()
  })

  it('401 vyvolá nové přihlášení', async () => {
    const unauthorized = vi.fn()
    const api = createApi({ fetch: (async () => new Response('{}', { status: 401 })) as unknown as typeof fetch, token: async () => null, unauthorized })
    await expect(api.get('/v1/users/me')).rejects.toBeInstanceOf(ApiError)
    expect(unauthorized).toHaveBeenCalledOnce()
  })
})

describe('revize z ETag (ADR-106)', () => {
  it('versioned vrátí tělo i revizi a upload pošle PUT bez tokenu', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ id: 'a' }), { status: 200, headers: { ETag: '"4"' } }))
    const api = createApi({ fetch: fetch as unknown as typeof globalThis.fetch, token: async () => 'tok', unauthorized: () => {} })
    expect(await api.versioned('GET', '/v1/attachments/a')).toEqual({ body: { id: 'a' }, etag: 4 })
    await api.upload('https://s3.test/put/a', { 'x-amz-checksum-sha256': 'x' }, new Blob(['abc']))
    const [url, init] = fetch.mock.calls[1] as unknown as [string, RequestInit]
    expect(url).toBe('https://s3.test/put/a')
    expect(init.method).toBe('PUT')
    expect(init.headers).toEqual({ 'x-amz-checksum-sha256': 'x' })
  })

  it('parseEtag přijme silný i slabý ETag', async () => {
    const { parseEtag } = await import('../src/api/client')
    expect([parseEtag('"7"'), parseEtag('W/"8"'), parseEtag('abc'), parseEtag(null)]).toEqual([7, 8, null, null])
  })
})
