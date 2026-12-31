import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router'
import { Label, Radio, RadioGroup } from 'react-aria-components'
import { useApi, useSession } from '../../api/ApiContext'
import type { Schemas } from '../../api/client'
import { Btn, Empty, FormDialog, Loading, PageHeader, ProblemAlert } from '../../components/ui'
import { useI18n } from '../../i18n/I18n'

type Request = Schemas['ErasureRequest']
type Page = { items: Request[]; next_cursor: string | null }
const REJECTION_CODES: Schemas['ErasureRejectionCode'][] = ['identity_not_verified', 'legal_retention', 'duplicate_request']

// Žádosti o výmaz odběratelů bez vazby na CRM (ADR-269). Schvaluje a zamítá jiný uživatel než žadatel, stáhnout smí
// žadatel nebo schvalovatel. Tlačítko se nenabídne tomu, komu by ho API odmítlo, rozhoduje ale API.
export function ErasureRequestsPage() {
  const api = useApi()
  const session = useSession()
  const i18n = useI18n()
  const { t } = i18n
  const client = useQueryClient()
  const q = useQuery({ queryKey: ['erasure-requests'], queryFn: () => api.get<Page>('/v1/privacy/erasure-requests', { limit: 100 }) })
  const [approving, setApproving] = useState<Request | null>(null)
  const [rejecting, setRejecting] = useState<Request | null>(null)
  const [code, setCode] = useState<string>('identity_not_verified')
  const [notice, setNotice] = useState<string | null>(null)
  const done = (text: string) => {
    setApproving(null)
    setRejecting(null)
    setNotice(text)
    void client.invalidateQueries({ queryKey: ['erasure-requests'] })
  }
  const approve = useMutation({ mutationFn: (r: Request) => api.post<Request>(`/v1/privacy/erasure-requests/${r.id}/approval`, undefined, { ifMatch: r.version }), onSuccess: () => done(t('web.erasure.approved')) })
  const reject = useMutation({ mutationFn: (r: Request) => api.post<Request>(`/v1/privacy/erasure-requests/${r.id}/rejection`, { rejection_code: code }, { ifMatch: r.version }), onSuccess: () => done(t('web.erasure.rejected')) })
  const withdraw = useMutation({ mutationFn: (r: Request) => api.post<Request>(`/v1/privacy/erasure-requests/${r.id}/withdrawal`, undefined, { ifMatch: r.version }), onSuccess: () => done(t('web.erasure.withdrawn')) })
  const me = session.user.id
  const canApprove = session.can('mk:privacy:approve')
  const canRequest = session.can('mk:privacy:request')
  const who = (id: string | null) => (id === null ? t('web.common.none') : id === me ? t('web.erasure.you') : id === 'journal_replay' ? t('web.erasure.journal_replay') : t('web.erasure.other_user'))
  return (
    <>
      <PageHeader title={t('web.erasure.title')} />
      <p className="lead">{t('web.erasure.intro')}</p>
      <p role="status" className="status">
        {notice}
      </p>
      <ProblemAlert error={q.error ?? withdraw.error} />
      {q.isPending ? (
        <Loading />
      ) : !q.data?.items.length ? (
        <Empty text={t('web.erasure.empty')} />
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">{t('web.erasure.subscriber')}</th>
                <th scope="col">{t('web.erasure.reason')}</th>
                <th scope="col">{t('web.erasure.state')}</th>
                <th scope="col">{t('web.erasure.requested')}</th>
                <th scope="col">{t('web.erasure.due')}</th>
                <th scope="col">{t('web.erasure.decided')}</th>
                <th scope="col">
                  <span className="sr-only">{t('web.common.actions')}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {q.data.items.map((r) => {
                const subject = r.email ?? t('web.subscribers.erased_email')
                return (
                  <tr key={r.id}>
                    <td>
                      <Link to={`/subscribers/${r.subscriber_id}`}>{subject}</Link>
                    </td>
                    <td>{t(`web.erasure_reason.${r.reason_code}`)}</td>
                    <td>
                      {t(`web.erasure_state.${r.state}`)}
                      {r.rejection_code ? ` (${t(`web.erasure_rejection.${r.rejection_code}`)})` : ''}
                    </td>
                    <td>
                      {i18n.dateTime(r.requested_at)}, {who(r.requested_by)}
                    </td>
                    <td>
                      {i18n.date(r.due_at)}
                      {r.overdue ? <span className="badge badge-overdue">{t('web.erasure.overdue')}</span> : null}
                    </td>
                    <td>{r.decided_at ? `${i18n.dateTime(r.decided_at)}, ${who(r.decided_by)}` : t('web.common.none')}</td>
                    <td className="row-actions">
                      {r.state === 'pending' && canApprove && r.requested_by !== me ? (
                        <>
                          <Btn variant="danger" onPress={() => setApproving(r)} aria-label={t('web.erasure.approve_for', { subscriber: subject })}>
                            {t('web.erasure.approve')}
                          </Btn>
                          <Btn variant="secondary" onPress={() => setRejecting(r)} aria-label={t('web.erasure.reject_for', { subscriber: subject })}>
                            {t('web.erasure.reject')}
                          </Btn>
                        </>
                      ) : null}
                      {r.state === 'pending' && canApprove && r.requested_by === me ? <span className="hint">{t('web.erasure.needs_other')}</span> : null}
                      {r.state === 'pending' && canRequest && (r.requested_by === me || canApprove) ? (
                        <Btn variant="secondary" onPress={() => withdraw.mutate(r)} aria-label={t('web.erasure.withdraw_for', { subscriber: subject })}>
                          {t('web.erasure.withdraw')}
                        </Btn>
                      ) : null}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      <FormDialog title={t('web.erasure.approve_title')} isOpen={approving !== null} onOpenChange={(o) => !o && setApproving(null)}>
        <p>{t('web.erasure.approve_text', { subscriber: approving?.email ?? '' })}</p>
        <ProblemAlert error={approve.error} />
        <div className="actions">
          <Btn variant="danger" isDisabled={approve.isPending} onPress={() => approving && approve.mutate(approving)}>
            {t('web.erasure.approve_confirm')}
          </Btn>
          <Btn variant="secondary" onPress={() => setApproving(null)}>
            {t('web.common.cancel')}
          </Btn>
        </div>
      </FormDialog>
      <FormDialog title={t('web.erasure.reject_title')} isOpen={rejecting !== null} onOpenChange={(o) => !o && setRejecting(null)}>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (rejecting) reject.mutate(rejecting)
          }}
        >
          <RadioGroup className="radio-group" value={code} onChange={setCode} isRequired>
            <Label>{t('web.erasure.rejection_code')}</Label>
            {REJECTION_CODES.map((c) => (
              <Radio key={c} value={c}>
                {t(`web.erasure_rejection.${c}`)}
              </Radio>
            ))}
          </RadioGroup>
          <ProblemAlert error={reject.error} />
          <div className="actions">
            <Btn type="submit" isDisabled={reject.isPending}>
              {t('web.erasure.reject_confirm')}
            </Btn>
            <Btn variant="secondary" onPress={() => setRejecting(null)}>
              {t('web.common.cancel')}
            </Btn>
          </div>
        </form>
      </FormDialog>
    </>
  )
}
