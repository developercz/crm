import { describe, expect, it, vi } from 'vitest'
import { act, render, renderHook, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { ApiError, createApi } from '../src/api/client'
import { useRecordChange, type ChangeOpts } from '../src/api/useRecordChange'
import { ProblemAlert } from '../src/components/ProblemAlert'
import { createI18n, I18nProvider } from '../src/i18n/I18n'
import { MESSAGES } from './fakeApi'
import { text } from './problem'

const notFound = { type: 'https://crm.example.cz/problems/not-found', title: text('api.problem.not_found'), status: 404 }

// Opakování požadavku se stejným Idempotency-Key vrací aktuální stav záznamu (ADR-142).
describe('opakovaný požadavek s Idempotency-Key', () => {
  it('klient pozná opakování podle hlavičky Idempotent-Replayed', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify(notFound), { status: 404, headers: { 'Content-Type': 'application/problem+json', 'Idempotent-Replayed': 'true' } }))
    const api = createApi({ fetch: fetch as unknown as typeof globalThis.fetch, token: async () => 'tok', unauthorized: () => {} })
    const err = (await api.post('/v1/leads/1/status', {}, { idempotencyKey: 'k' }).catch((e: unknown) => e)) as ApiError
    expect(err.replayed).toBe(true)
    expect(new ApiError(404, notFound).replayed).toBe(false)
  })

  const setup = (send: (body: string, o: ChangeOpts) => Promise<{ id: string; version: number }>) => {
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
    client.setQueryData(['lead', '1'], { id: '1', version: 1 })
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    const hook = renderHook(() => useRecordChange<{ id: string; version: number }, string>({ key: ['lead', '1'], version: 1, send }), { wrapper })
    return { client, hook }
  }

  it('opakovaná odpověď s vyšší verzí nahradí záznam v cache', async () => {
    const { client, hook } = setup(async () => ({ id: '1', version: 3 }))
    act(() => hook.result.current.submit('x'))
    await waitFor(() => expect(hook.result.current.mutation.isSuccess).toBe(true))
    expect(client.getQueryData(['lead', '1'])).toEqual({ id: '1', version: 3 })
  })

  it('404 s příznakem opakování vymění klíč, obnoví záznam a hlášení řekne, že změna proběhla', async () => {
    const keys: string[] = []
    const { client, hook } = setup(async (_b, o) => {
      keys.push(o.idempotencyKey)
      throw new ApiError(404, notFound, true)
    })
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    act(() => hook.result.current.submit('x'))
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['lead', '1'] }))
    act(() => hook.result.current.submit('x'))
    await waitFor(() => expect(keys).toHaveLength(2))
    expect(keys[1]).not.toBe(keys[0])

    const i18n = createI18n('cs-CZ', 'Europe/Prague', MESSAGES)
    render(
      <I18nProvider value={i18n}>
        <ProblemAlert error={hook.result.current.mutation.error} />
      </I18nProvider>,
    )
    expect(screen.getByRole('alert').textContent).toContain(MESSAGES['error.replayed_not_found']!)
  })

  it('běžná 404 bez opakování klíč nemění a ukáže obecný text', async () => {
    const keys: string[] = []
    const { hook } = setup(async (_b, o) => {
      keys.push(o.idempotencyKey)
      throw new ApiError(404, notFound)
    })
    act(() => hook.result.current.submit('x'))
    await waitFor(() => expect(hook.result.current.mutation.isError).toBe(true))
    act(() => hook.result.current.submit('x'))
    await waitFor(() => expect(keys).toHaveLength(2))
    expect(keys[1]).toBe(keys[0])
    render(
      <I18nProvider value={createI18n('cs-CZ', 'Europe/Prague', MESSAGES)}>
        <ProblemAlert error={hook.result.current.mutation.error} />
      </I18nProvider>,
    )
    expect(screen.getByRole('alert').textContent).toContain(MESSAGES['error.not_found']!)
  })
})
