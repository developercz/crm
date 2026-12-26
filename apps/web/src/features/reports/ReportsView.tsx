import { useQuery } from '@tanstack/react-query'
import { useNavigate, useSearchParams } from 'react-router'
import { Button, Cell, Column, Row, Table, TableBody, TableHeader } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import type { Report } from '../../api/types'
import { localized, useI18n } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { EmptyState } from '../../components/EmptyState'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import ui from '../../components/ui.module.css'
import { Choice } from './controls'
import { entityLabel, useReportCatalog, visibilityLabel } from './labels'

// Seznam reportů jako pohled (UX 5): výchozí pohledy Všechny, Moje, Týmu a Firmy podle viditelnosti a filtr entity
// v URL, aby šel výběr sdílet odkazem. API vrací jen reporty, které uživatel vidí (ADR-184). Nový report jen
// s crm:reports:write, role readonly uložené reporty jen spouští.
// Pohled inactive je jen pro správce: záznamy neaktivních vlastníků včetně soukromých k předání nástupci (ADR-194).
const VIEWS = ['all', 'private', 'team', 'company', 'inactive'] as const
const ALL = 'all'

export function ReportsView() {
  const i18n = useI18n()
  const { t } = i18n
  const api = useApi()
  const navigate = useNavigate()
  const { can } = useSession()
  const [params, setParams] = useSearchParams()
  const views = VIEWS.filter((v) => v !== 'inactive' || can('crm:settings:admin'))
  const view = (views as readonly string[]).includes(params.get('visibility') ?? '') ? (params.get('visibility') as (typeof VIEWS)[number]) : ALL
  const entity = params.get('entity') ?? ALL
  const catalog = useReportCatalog()
  const query = { ...(view === 'inactive' ? { owner_inactive: true } : view !== ALL ? { visibility: view } : {}), ...(entity !== ALL ? { entity } : {}) }
  const list = useQuery({ queryKey: ['reports', 'list', query], queryFn: () => api.get<{ items: Report[] }>('/v1/reports', query) })
  const set = (key: string, value: string) => {
    const next = new URLSearchParams(params)
    if (value === ALL) next.delete(key)
    else next.set(key, value)
    setParams(next)
  }
  const items = list.data?.items ?? []
  const create = can('crm:reports:write') ? (
    <Button className={`${ui.button} ${ui.primary}`} onPress={() => void navigate(entity !== ALL ? `/reports/new?entity=${entity}` : '/reports/new')} data-shortcut="new">
      {t('reports.create')}
    </Button>
  ) : null
  return (
    <section aria-labelledby="reports-title">
      <div className={ui.toolbar}>
        <h1 id="reports-title">{t('nav.reports')}</h1>
        <div className={ui.rowActions}>{create}</div>
      </div>
      <div className={ui.toolbar}>
        <div className={`${ui.rowActions} ${ui.alignEnd}`}>
          <Choice label={t('views.picker')} value={view} onChange={(v) => set('visibility', v)} options={views.map((v) => ({ id: v, label: t('reports.view', { view: v }) }))} />
          <Choice
            label={t('reports.entity_label')}
            value={entity}
            onChange={(v) => set('entity', v)}
            options={[{ id: ALL, label: t('reports.entity_any') }, ...(catalog.data?.entities ?? []).map((e) => ({ id: e.entity, label: entityLabel(t, e.entity) }))]}
          />
        </div>
      </div>
      <ProblemAlert error={list.error ?? catalog.error} />
      {list.isPending ? (
        <Skeleton lines={5} label={t('common.loading')} />
      ) : !items.length && !list.error ? (
        <EmptyState text={t('reports.empty', { view })} action={create} />
      ) : items.length ? (
        <div className={ui.tableContainer}>
          <Table aria-labelledby="reports-title" className={ui.table}>
            <TableHeader>
              <Column isRowHeader>{t('reports.name')}</Column>
              <Column>{t('reports.entity_label')}</Column>
              <Column>{t('reports.visibility_label')}</Column>
              <Column>{t('reports.updated')}</Column>
            </TableHeader>
            <TableBody items={items}>
              {(r) => (
                <Row id={r.id} href={`/reports/${r.id}`}>
                  <Cell>{localized(r.name, r.name_translations, i18n.locale)}</Cell>
                  <Cell>{entityLabel(t, r.definition.entity)}</Cell>
                  <Cell>{visibilityLabel(t, r)}</Cell>
                  <Cell>{i18n.dateTime(r.updated_at)}</Cell>
                </Row>
              )}
            </TableBody>
          </Table>
        </div>
      ) : null}
    </section>
  )
}
