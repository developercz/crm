import { useQuery } from '@tanstack/react-query'
import { Link, useNavigate } from 'react-router'
import { useApi, useSession } from '../../api/ApiContext'
import type { Schemas } from '../../api/client'
import { Btn, Empty, Loading, PageHeader, ProblemAlert } from '../../components/ui'
import { useI18n } from '../../i18n/I18n'

// Seznam šablon e-mailů (ADR-258). Obsah se načítá až v editoru.
export function TemplatesPage() {
  const api = useApi()
  const session = useSession()
  const i18n = useI18n()
  const { t } = i18n
  const navigate = useNavigate()
  const q = useQuery({ queryKey: ['templates'], queryFn: () => api.get<{ items: Schemas['TemplateSummary'][] }>('/v1/templates') })
  return (
    <>
      <PageHeader title={t('web.templates.title')} actions={session.can('mk:templates:write') ? <Btn onPress={() => void navigate('/templates/new')}>{t('web.templates.new')}</Btn> : null} />
      <ProblemAlert error={q.error} />
      {q.isPending ? (
        <Loading />
      ) : !q.data?.items.length ? (
        <Empty text={t('web.templates.empty')} />
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">{t('web.templates.name')}</th>
                <th scope="col">{t('web.templates.locales')}</th>
                <th scope="col">{t('web.templates.current_version')}</th>
                <th scope="col">{t('web.templates.status')}</th>
                <th scope="col">{t('web.templates.updated')}</th>
              </tr>
            </thead>
            <tbody>
              {q.data.items.map((tpl) => (
                <tr key={tpl.id}>
                  <td>
                    <Link to={`/templates/${tpl.id}`}>{tpl.name}</Link>
                  </td>
                  <td>{i18n.list(tpl.locales.map((l) => i18n.languageName(l)))}</td>
                  <td>{i18n.number(tpl.current_version)}</td>
                  <td>{t(`web.record_status.${tpl.status}`)}</td>
                  <td>{i18n.dateTime(tpl.updated_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  )
}
