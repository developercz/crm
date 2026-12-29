import { useState, type FormEvent } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router'
import { Button, Input, Label, SearchField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import type { Schemas } from '../../api/client'
import { Empty, Loading, PageHeader, ProblemAlert } from '../../components/ui'
import { useI18n } from '../../i18n/I18n'

type Page = { items: Schemas['Subscriber'][]; next_cursor: string | null }

// Odběratelé (ADR-224). Hledá se jen přesnou adresou, hledání podle části adresy API nemá.
export function SubscribersPage() {
  const api = useApi()
  const i18n = useI18n()
  const { t } = i18n
  const [input, setInput] = useState('')
  const [email, setEmail] = useState('')
  const q = useQuery({ queryKey: ['subscribers', email], queryFn: () => api.get<Page>('/v1/subscribers', { email, limit: 50 }) })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    setEmail(input.trim())
  }
  return (
    <>
      <PageHeader title={t('web.subscribers.title')} />
      <form className="toolbar" role="search" onSubmit={submit}>
        <SearchField className="field inline" value={input} onChange={setInput} onClear={() => setEmail('')}>
          <Label>{t('web.subscribers.search')}</Label>
          <Input />
        </SearchField>
        <Button type="submit" className="btn btn-secondary">
          {t('web.subscribers.search_button')}
        </Button>
      </form>
      <ProblemAlert error={q.error} />
      {q.isPending ? (
        <Loading />
      ) : q.data && q.data.items.length === 0 ? (
        <Empty text={t('web.subscribers.empty')} />
      ) : (
        <div className="table-wrap">
          <table>
            <caption className="sr-only">{t('web.subscribers.title')}</caption>
            <thead>
              <tr>
                <th scope="col">{t('web.subscribers.email')}</th>
                <th scope="col">{t('web.subscribers.status')}</th>
                <th scope="col">{t('web.subscribers.source')}</th>
                <th scope="col">{t('web.subscribers.confirmed')}</th>
                <th scope="col">{t('web.subscribers.flags')}</th>
              </tr>
            </thead>
            <tbody>
              {q.data?.items.map((s) => (
                <tr key={s.id}>
                  <td>
                    <Link to={`/subscribers/${s.id}`}>{s.email ?? t('web.subscribers.erased_email')}</Link>
                  </td>
                  <td>{t(`web.subscriber_status.${s.status}`)}</td>
                  <td>{t(`web.source.${s.source}`)}</td>
                  <td>{s.confirmed_at ? i18n.dateTime(s.confirmed_at) : t('web.common.no')}</td>
                  <td>{[s.suppressed ? t('web.subscribers.suppressed') : null, s.locked ? t('web.subscribers.locked') : null, s.crm_contact_id || s.crm_lead_id ? t('web.subscribers.linked') : null].filter(Boolean).join(', ') || t('web.common.none')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  )
}
