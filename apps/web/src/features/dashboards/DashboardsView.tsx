import { useQuery } from '@tanstack/react-query'
import { useNavigate, useSearchParams } from 'react-router'
import { Button, Cell, Column, Row, Table, TableBody, TableHeader } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import type { Dashboard } from '../../api/types'
import { localized, useI18n } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { EmptyState } from '../../components/EmptyState'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import ui from '../../components/ui.module.css'
import { Choice } from '../reports/controls'
import { visibilityLabel } from '../reports/labels'

// Seznam dashboardů s výchozími pohledy podle viditelnosti jako seznam reportů (ADR-188, ADR-190).
// Pohled inactive je jen pro správce: záznamy neaktivních vlastníků včetně soukromých k předání nástupci (ADR-194).
const VIEWS = ['all', 'private', 'team', 'company', 'inactive'] as const

export function DashboardsView() {
  const i18n = useI18n()
  const { t } = i18n
  const api = useApi()
  const navigate = useNavigate()
  const { can } = useSession()
  const [params, setParams] = useSearchParams()
  const views = VIEWS.filter((v) => v !== 'inactive' || can('crm:settings:admin'))
  const view = (views as readonly string[]).includes(params.get('visibility') ?? '') ? (params.get('visibility') as (typeof VIEWS)[number]) : 'all'
  const query = view === 'inactive' ? { owner_inactive: true } : view !== 'all' ? { visibility: view } : {}
  const list = useQuery({ queryKey: ['dashboards', 'list', query], queryFn: () => api.get<{ items: Dashboard[] }>('/v1/dashboards', query) })
  const items = list.data?.items ?? []
  const create = can('crm:reports:write') ? (
    <Button className={`${ui.button} ${ui.primary}`} onPress={() => void navigate('/dashboards/new')} data-shortcut="new">
      {t('dashboards.create')}
    </Button>
  ) : null
  return (
    <section aria-labelledby="dashboards-title">
      <div className={ui.toolbar}>
        <h1 id="dashboards-title">{t('nav.dashboards')}</h1>
        <div className={ui.rowActions}>{create}</div>
      </div>
      <div className={ui.toolbar}>
        <div className={`${ui.rowActions} ${ui.alignEnd}`}>
          <Choice
            label={t('views.picker')}
            value={view}
            onChange={(v) => {
              const next = new URLSearchParams(params)
              if (v === 'all') next.delete('visibility')
              else next.set('visibility', v)
              setParams(next)
            }}
            options={views.map((v) => ({ id: v, label: t('dashboards.view', { view: v }) }))}
          />
        </div>
      </div>
      <ProblemAlert error={list.error} />
      {list.isPending ? (
        <Skeleton lines={5} label={t('common.loading')} />
      ) : !items.length && !list.error ? (
        <EmptyState text={t('dashboards.empty', { view })} action={create} />
      ) : items.length ? (
        <div className={ui.tableContainer}>
          <Table aria-labelledby="dashboards-title" className={ui.table}>
            <TableHeader>
              <Column isRowHeader>{t('dashboards.name')}</Column>
              <Column>{t('dashboards.components')}</Column>
              <Column>{t('reports.visibility_label')}</Column>
              <Column>{t('reports.updated')}</Column>
            </TableHeader>
            <TableBody items={items}>
              {(d) => (
                <Row id={d.id} href={`/dashboards/${d.id}`}>
                  <Cell>{localized(d.name, d.name_translations, i18n.locale)}</Cell>
                  <Cell>{i18n.number(d.components.length)}</Cell>
                  <Cell>{visibilityLabel(t, d)}</Cell>
                  <Cell>{i18n.dateTime(d.updated_at)}</Cell>
                </Row>
              )}
            </TableBody>
          </Table>
        </div>
      ) : null}
    </section>
  )
}
