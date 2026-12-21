import { useRef } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ApiError } from './client'

export type ChangeOpts = { idempotencyKey: string; ifMatch: number }

// Změna záznamu s If-Match a jedním Idempotency-Key na pokus (UX 9). Klíč se mění jen po úspěchu: neúspěšný požadavek
// server v transakci vrátí i s rezervací klíče, takže opakování po výpadku sítě se stejným klíčem nic nezdvojí.
// Když server změnu uložil, ale odpověď se ztratila, opakování vrátí aktuální stav záznamu, ne kopii původní odpovědi,
// takže version může být vyšší, než by vrátil původní zápis (ADR-142). Odpověď nahradí záznam v cache a obnoví seznamy
// uvedené v related. Konflikt 412 se hlásí zvlášť, aby UI nabídlo načtení znovu. Opakování s 404 a příznakem replayed
// znamená, že změna se provedla, ale záznam už uživatel nevidí: klíč se vymění a záznam i seznamy se obnoví.
export function useRecordChange<R, B>(opts: {
  key: unknown[]
  version: number
  send(body: B, o: ChangeOpts): Promise<R>
  store?(result: R): R
  related?: unknown[][]
  onDone?(result: R): void
}) {
  const queryClient = useQueryClient()
  const idempotencyKey = useRef(crypto.randomUUID())
  const mutation = useMutation({
    mutationFn: ({ body, version }: { body: B; version: number }) => opts.send(body, { idempotencyKey: idempotencyKey.current, ifMatch: version }),
    onSuccess: async (result) => {
      idempotencyKey.current = crypto.randomUUID()
      queryClient.setQueryData(opts.key, opts.store ? opts.store(result) : result)
      opts.onDone?.(result)
      for (const k of opts.related ?? []) await queryClient.invalidateQueries({ queryKey: k })
    },
    onError: async (error) => {
      if (!(error instanceof ApiError && error.replayed && error.status === 404)) return
      idempotencyKey.current = crypto.randomUUID()
      for (const k of [opts.key, ...(opts.related ?? [])]) await queryClient.invalidateQueries({ queryKey: k })
    },
  })
  const conflict = mutation.error instanceof ApiError && mutation.error.status === 412
  const reload = async () => {
    mutation.reset()
    await queryClient.invalidateQueries({ queryKey: opts.key })
  }
  return { mutation, conflict, reload, submit: (body: B) => mutation.mutate({ body, version: opts.version }) }
}
