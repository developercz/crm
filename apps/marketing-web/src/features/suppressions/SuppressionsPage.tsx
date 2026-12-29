import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useApi, useSession } from '../../api/ApiContext'
import { ApiError, type Schemas } from '../../api/client'
import { Btn, Empty, Field, Loading, PageHeader, ProblemAlert } from '../../components/ui'
import { useI18n } from '../../i18n/I18n'

type Page = { items: Schemas['Suppression'][]; next_cursor: string | null }

// Potlačovací seznam (ADR-226 bod 5). Adresa je uložená jen jako otisk, ukáže se jen u existujícího odběratele.
// Odebrat jde jen ručně přidanou položku a jen s citlivým oprávněním.
export function SuppressionsPage() {
  const api = useApi()
  const session = useSession()
  const i18n = useI18n()
  const { t } = i18n
  const client = useQueryClient()
  const q = useQuery({ queryKey: ['suppressions'], queryFn: () => api.get<Page>('/v1/suppressions', { limit: 100 }) })
  const [email, setEmail] = useState('')
  const [notice, setNotice] = useState<string | null>(null)
  const add = useMutation({
    mutationFn: () => api.post<Schemas['Suppression']>('/v1/suppressions', { email }),
    onSuccess: () => {
      setEmail('')
      setNotice(t('web.suppressions.added'))
      void client.invalidateQueries({ queryKey: ['suppressions'] })
    },
  })
  const remove = useMutation({
    mutationFn: (id: string) => api.delete(`/v1/suppressions/${id}`),
    onSuccess: () => {
      setNotice(t('web.suppressions.removed'))
      void client.invalidateQueries({ queryKey: ['suppressions'] })
    },
  })
  const errors = add.error instanceof ApiError ? add.error.fieldErrors() : {}
  return (
    <>
      <PageHeader title={t('web.suppressions.title')} />
      <p className="lead">{t('web.suppressions.intro')}</p>
      {session.can('mk:suppressions:write') ? (
        <form
          className="toolbar"
          onSubmit={(e) => {
            e.preventDefault()
            add.mutate()
          }}
        >
          <Field label={t('web.suppressions.email')} name="email" type="email" value={email} onChange={setEmail} isRequired autoComplete="off" {...(errors.email ? { error: errors.email } : {})} />
          <Btn type="submit" isDisabled={add.isPending}>
            {t('web.suppressions.add')}
          </Btn>
        </form>
      ) : null}
      <p role="status" className="status">
        {notice}
      </p>
      <ProblemAlert error={q.error ?? remove.error} />
      {q.isPending ? (
        <Loading />
      ) : !q.data?.items.length ? (
        <Empty text={t('web.suppressions.empty')} />
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">{t('web.suppressions.address')}</th>
                <th scope="col">{t('web.suppressions.reason')}</th>
                <th scope="col">{t('web.suppressions.created')}</th>
                <th scope="col">
                  <span className="sr-only">{t('web.common.actions')}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {q.data.items.map((s) => (
                <tr key={s.id}>
                  <td>{s.email ?? <span className="muted">{t('web.suppressions.hash_only')}</span>}</td>
                  <td>{t(`web.suppression_reason.${s.reason}`)}</td>
                  <td>{i18n.dateTime(s.created_at)}</td>
                  <td>
                    {s.reason === 'manual' && session.can('mk:suppressions:remove') ? (
                      <Btn variant="secondary" onPress={() => remove.mutate(s.id)} aria-label={t('web.suppressions.remove_for', { address: s.email ?? t('web.suppressions.hash_only') })}>
                        {t('web.suppressions.remove')}
                      </Btn>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  )
}
