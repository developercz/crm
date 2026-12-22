import { describe, expect, it, vi } from 'vitest'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { ApiError, createApi, retryAfterSeconds } from '../src/api/client'
import { RateLimitState } from '../src/api/rateLimit'
import { fakeApi } from './fakeApi'
import { axeViolations } from './axe'

const limited = (seconds: number) => new ApiError(429, { type: 'https://crm.example.cz/problems/rate-limited', title: 'Překročen limit požadavků', status: 429 }, false, seconds)
const problem429 = (seconds: number) =>
  new Response(JSON.stringify({ type: 'https://crm.example.cz/problems/rate-limited', title: 'Překročen limit požadavků', status: 429 }), { status: 429, headers: { 'Retry-After': String(seconds), 'Content-Type': 'application/problem+json' } })

describe('klient API a odpověď 429 (ADR-163)', () => {
  it('Retry-After přečte jako celé sekundy, GET s čekáním do 5 s jednou zopakuje, zápis neopakuje', async () => {
    expect([retryAfterSeconds('3'), retryAfterSeconds(' 0'), retryAfterSeconds('Wed, 21 Oct 2026 07:28:00 GMT'), retryAfterSeconds(null)]).toEqual([3, 1, null, null])
    const slept: number[] = []
    const fetch = vi.fn().mockResolvedValueOnce(problem429(2)).mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }))
    const api = createApi({ fetch: fetch as unknown as typeof globalThis.fetch, token: async () => 'tok', unauthorized: () => {}, sleep: async (ms) => void slept.push(ms) })
    expect(await api.get('/v1/accounts')).toEqual({ ok: true })
    expect(slept).toEqual([2000])
    expect(fetch).toHaveBeenCalledTimes(2)

    const post = vi.fn().mockResolvedValue(problem429(2))
    const writes = createApi({ fetch: post as unknown as typeof globalThis.fetch, token: async () => 'tok', unauthorized: () => {}, sleep: async () => {} })
    const err = await writes.post('/v1/accounts', { name: 'A' }, { idempotencyKey: 'k' }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect([(err as ApiError).status, (err as ApiError).retryAfter, (err as ApiError).slug]).toEqual([429, 2, 'rate-limited'])
    expect(post).toHaveBeenCalledTimes(1)
  })

  it('GET s delším čekáním než 5 s ani opakovaná 429 se znovu neposílá', async () => {
    const fetch = vi.fn().mockImplementation(async () => problem429(30))
    const api = createApi({ fetch: fetch as unknown as typeof globalThis.fetch, token: async () => null, unauthorized: () => {}, sleep: async () => {} })
    expect(((await api.get('/v1/accounts').catch((e: unknown) => e)) as ApiError).retryAfter).toBe(30)
    expect(fetch).toHaveBeenCalledTimes(1)
    const twice = vi.fn().mockImplementation(async () => problem429(1))
    const again = createApi({ fetch: twice as unknown as typeof globalThis.fetch, token: async () => null, unauthorized: () => {}, sleep: async () => {} })
    expect(((await again.get('/v1/accounts').catch((e: unknown) => e)) as ApiError).status).toBe(429)
    expect(twice).toHaveBeenCalledTimes(2)
  })

  it('čekání se prodlužuje jen delší hodnotou a po uplynutí je nula', () => {
    let now = 1000
    const s = new RateLimitState(() => now)
    s.note(5)
    s.note(2)
    expect(s.remaining()).toBe(5)
    now += 4500
    expect(s.remaining()).toBe(1)
    now += 600
    expect(s.remaining()).toBe(0)
  })
})

describe('hláška 429 a zakázaná akce v UI (ADR-163)', () => {
  it('po 429 ukáže počet sekund, akce je zakázaná do konce čekání a pak projde se stejným klíčem idempotence', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const fake = fakeApi()
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
      const { container } = render(<App api={fake.api} logout={() => {}} initialPath="/accounts" />)
      await user.click(await screen.findByRole('button', { name: 'Nová firma' }))
      const dialog = await screen.findByRole('dialog', { name: 'Nová firma' })
      await user.type(within(dialog).getByRole('textbox', { name: /Název/ }), 'Kvóta s.r.o.')
      fake.failNext.set('POST /v1/accounts', limited(3))
      const submit = within(dialog).getByRole('button', { name: 'Založit firmu' })
      await user.click(submit)
      expect(await within(dialog).findByText('Příliš mnoho požadavků. Akci můžete zopakovat za 3 sekundy.')).toBeTruthy()
      expect(submit.hasAttribute('disabled') || submit.getAttribute('aria-disabled') === 'true' || submit.hasAttribute('data-disabled')).toBe(true)
      expect(await axeViolations(container)).toEqual([])
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000)
      })
      expect(within(dialog).getByText('Příliš mnoho požadavků. Akci můžete zopakovat za 2 sekundy.')).toBeTruthy()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2100)
      })
      expect(within(dialog).getByText('Limit požadavků vypršel, akci můžete zopakovat.')).toBeTruthy()
      expect(submit.hasAttribute('data-disabled')).toBe(false)
      await user.click(submit)
      expect(await screen.findByRole('heading', { name: 'Kvóta s.r.o.', level: 1 })).toBeTruthy()
      const posts = fake.calls.filter((c) => c.method === 'POST' && c.path === '/v1/accounts')
      expect(posts).toHaveLength(2)
      expect((posts[0]!.opts as { idempotencyKey: string }).idempotencyKey).toBe((posts[1]!.opts as { idempotencyKey: string }).idempotencyKey)
    } finally {
      vi.useRealTimers()
    }
  })

  it('503 upstream-throttled říká, že je přetížený externí systém, a nabídne opakování', async () => {
    const fake = fakeApi({ permissions: ['crm:settings:admin', 'crm:users:read'] })
    fake.failNext.set('GET /v1/accounts', new ApiError(503, { type: 'https://crm.example.cz/problems/upstream-throttled', title: 'Externí systém je přetížený', status: 503, detail: 'za 2 s' }, false, 2))
    render(<App api={fake.api} logout={() => {}} initialPath="/accounts" />)
    expect(await screen.findByText('Externí systém teď nepřijímá další požadavky. Zkuste to za chvíli znovu.')).toBeTruthy()
  })

  it('429 při startu aplikace: hlášení z API a po Retry-After se aplikace sama načte', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const fake = fakeApi()
      fake.failNext.set('GET /v1/users/me', limited(2))
      render(<App api={fake.api} logout={() => {}} initialPath="/accounts" />)
      expect((await screen.findByRole('alert')).textContent).toBe('Překročen limit požadavků')
      expect(screen.queryByRole('heading', { name: 'Firmy', level: 1 })).toBeNull()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2100)
      })
      expect(await screen.findByRole('heading', { name: 'Firmy', level: 1 })).toBeTruthy()
      expect(fake.calls.filter((c) => c.method === 'GET' && c.path === '/v1/users/me')).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('opakování startu po 429 neposílá znovu odpovědi, které už přišly', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const fake = fakeApi()
      fake.failNext.set('GET /v1/settings/features', limited(1))
      render(<App api={fake.api} logout={() => {}} initialPath="/accounts" />)
      expect((await screen.findByRole('alert')).textContent).toBe('Překročen limit požadavků')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1100)
      })
      expect(await screen.findByRole('heading', { name: 'Firmy', level: 1 })).toBeTruthy()
      const gets = (path: string) => fake.calls.filter((c) => c.method === 'GET' && c.path === path).length
      expect([gets('/v1/users/me'), gets('/v1/settings/policies'), gets('/v1/settings/features')]).toEqual([1, 1, 2])
    } finally {
      vi.useRealTimers()
    }
  })

  it('jiná chyba při startu se sama neopakuje', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const fake = fakeApi()
      fake.failNext.set('GET /v1/users/me', new ApiError(500, { type: 'about:blank', title: 'Interní chyba', status: 500 }))
      render(<App api={fake.api} logout={() => {}} initialPath="/accounts" />)
      expect((await screen.findByRole('alert')).textContent).toBe('Interní chyba')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10000)
      })
      expect(fake.calls.filter((c) => c.method === 'GET' && c.path === '/v1/users/me')).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })
})
