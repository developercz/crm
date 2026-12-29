import { useQuery } from '@tanstack/react-query'
import { Link, useNavigate } from 'react-router'
import { useApi, useSession } from '../../api/ApiContext'
import type { Schemas } from '../../api/client'
import { Btn, Empty, Loading, PageHeader, ProblemAlert } from '../../components/ui'
import { useI18n } from '../../i18n/I18n'

// Formuláře přihlášení k odběru pro cizí weby (ADR-231).
export function FormsPage() {
  const api = useApi()
  const session = useSession()
  const i18n = useI18n()
  const { t } = i18n
  const navigate = useNavigate()
  const q = useQuery({ queryKey: ['forms'], queryFn: () => api.get<{ items: Schemas['Form'][] }>('/v1/forms') })
  return (
    <>
      <PageHeader title={t('web.forms.title')} actions={session.can('mk:forms:write') ? <Btn onPress={() => void navigate('/forms/new')}>{t('web.forms.new')}</Btn> : null} />
      <ProblemAlert error={q.error} />
      {q.isPending ? (
        <Loading />
      ) : !q.data?.items.length ? (
        <Empty text={t('web.forms.empty')} />
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">{t('web.forms.name')}</th>
                <th scope="col">{t('web.forms.origins')}</th>
                <th scope="col">{t('web.forms.status')}</th>
                <th scope="col">{t('web.forms.updated')}</th>
              </tr>
            </thead>
            <tbody>
              {q.data.items.map((f) => (
                <tr key={f.id}>
                  <td>
                    <Link to={`/forms/${f.id}`}>{f.name}</Link>
                  </td>
                  <td>{f.allowed_origins.length ? i18n.list(f.allowed_origins) : t('web.forms.hosted_only')}</td>
                  <td>{t(`web.record_status.${f.status}`)}</td>
                  <td>{i18n.dateTime(f.updated_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  )
}
