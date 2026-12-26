import { useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, FieldError, Form, Input, Label, Radio, RadioGroup, TextArea, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { Dashboard, DashboardComponent, DashboardCreate, DashboardFilter, DashboardUpdate, Report, Team } from '../../api/types'
import { localized, useI18n } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { ConflictAlert } from '../../components/ConflictAlert'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { SubmitButton } from '../../components/SubmitButton'
import ui from '../../components/ui.module.css'
import { Choice, ItemRow } from '../reports/controls'
import { entityLabel, fieldLabel, useReportCatalog } from '../reports/labels'
import { HEIGHTS, WIDTHS, canManageDashboard, fitsAudience, flow, ordered, type Visibility } from './model'
import { DashboardFilterFields } from './DashboardFilterFields'
import styles from './Dashboards.module.css'

// Nový dashboard (/dashboards/new) a úprava (/dashboards/:id/edit), ADR-190. Komponenty jsou seznam v pořadí s šířkou
// a výškou, pozice v mřížce 12 sloupců se z pořadí spočítají po řádcích, takže se nikdy nepřekrývají a pořadí jde měnit
// tlačítky i klávesnicí. Nabízejí se jen reporty, které uvidí každý čtenář dashboardu.
type Item = { key: string; id?: string; report_id: string; w: number; h: number; period_field?: string | null }
const DEFAULT_PERIOD = 'default'
const NO_PERIOD = 'none'

export function DashboardEditorPage() {
  const { id } = useParams()
  const api = useApi()
  const { t } = useI18n()
  const session = useSession()
  const dashboard = useQuery({ queryKey: ['dashboards', 'detail', id], enabled: !!id, queryFn: () => api.get<Dashboard>(`/v1/dashboards/${id}`) })
  const denied = (
    <div role="alert" className={ui.alert}>
      <strong>{t('error.forbidden')}</strong>
    </div>
  )
  if (!session.can('crm:reports:write')) return denied
  if (dashboard.error) return <ProblemAlert error={dashboard.error} />
  if (id && !dashboard.data) return <Skeleton lines={6} label={t('common.loading')} />
  if (dashboard.data && !canManageDashboard(session, dashboard.data)) return denied
  return <DashboardEditor key={`${id ?? 'new'}:${dashboard.data?.version ?? 0}`} dashboard={dashboard.data ?? null} onReload={() => void dashboard.refetch()} />
}

function DashboardEditor({ dashboard, onReload }: { dashboard: Dashboard | null; onReload(): void }) {
  const i18n = useI18n()
  const { t } = i18n
  const api = useApi()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { can, user } = useSession()
  const admin = can('crm:settings:admin')
  const share = can('crm:reports:share')
  const catalog = useReportCatalog()
  const reports = useQuery({ queryKey: ['reports', 'list', {}], queryFn: () => api.get<{ items: Report[] }>('/v1/reports') })
  const teams = useQuery({ queryKey: ['teams', 'active'], enabled: !dashboard && share && can('crm:users:read'), queryFn: () => api.get<{ items: Team[] }>('/v1/org/teams') })
  const [name, setName] = useState(dashboard?.name ?? '')
  const [description, setDescription] = useState(dashboard?.description ?? '')
  const [visibility, setVisibility] = useState<Visibility>(dashboard?.visibility ?? 'private')
  const candidates = (teams.data?.items ?? []).filter((x) => x.status === 'active' && (admin || x.id === user.team_id))
  const [teamChoice, setTeamChoice] = useState<string | null>(null)
  const teamId = dashboard ? dashboard.team_id : visibility === 'team' ? (teamChoice ?? (candidates.find((x) => x.id === user.team_id) ?? candidates[0])?.id ?? null) : null
  const [filter, setFilter] = useState<DashboardFilter>(dashboard?.filter ?? {})
  const [items, setItems] = useState<Item[]>(() => ordered(dashboard?.components ?? []).map((c) => ({ key: c.id, id: c.id, report_id: c.report_id, w: c.w, h: c.h, ...(c.period_field !== undefined ? { period_field: c.period_field } : {}) })))
  const [adding, setAdding] = useState<string | null>(null)
  const key = useRef(crypto.randomUUID())
  const audience = dashboard ? dashboard.visibility : visibility
  const allReports = reports.data?.items ?? []
  const offered = allReports.filter((r) => fitsAudience(r, audience, teamId))
  const reportOf = (rid: string) => allReports.find((r) => r.id === rid)
  const reportName = (rid: string) => {
    const r = reportOf(rid)
    if (r) return localized(r.name, r.name_translations, i18n.locale)
    const c = dashboard?.components.find((x) => x.report_id === rid)
    return c?.report.available ? localized(c.report.name ?? '', c.report.name_translations, i18n.locale) : t('dashboards.unavailable_title')
  }
  const components = (): DashboardComponent[] => flow(items).map((i) => ({ ...(i.id ? { id: i.id } : {}), report_id: i.report_id, x: i.x, y: i.y, w: i.w, h: i.h, ...(i.period_field !== undefined ? { period_field: i.period_field } : {}) }))
  const save = useMutation({
    mutationFn: async (overwrite: boolean) => {
      const base = { name: name.trim(), description: description.trim() || null, filter, components: components() }
      if (!dashboard) {
        const body: DashboardCreate = { ...base, visibility, ...(teamId && visibility === 'team' ? { team_id: teamId } : {}) }
        return api.post<Dashboard>('/v1/dashboards', body, { idempotencyKey: key.current })
      }
      const version = overwrite ? (await api.get<Dashboard>(`/v1/dashboards/${dashboard.id}`)).version : dashboard.version
      const body: DashboardUpdate = base
      return api.patch<Dashboard>(`/v1/dashboards/${dashboard.id}`, body, { ifMatch: version })
    },
    onSuccess: async (d) => {
      key.current = crypto.randomUUID()
      queryClient.setQueryData(['dashboards', 'detail', d.id], d)
      await queryClient.invalidateQueries({ queryKey: ['dashboards', 'list'] })
      void navigate(`/dashboards/${d.id}`)
    },
  })
  const conflict = save.error instanceof ApiError && save.error.status === 412
  const fieldErrors = save.error instanceof ApiError && save.error.status === 422 ? save.error.fieldErrors() : {}
  const errOf = (i: number) => fieldErrors[`components.${i}.report_id`] ?? fieldErrors[`components.${i}.w`] ?? fieldErrors[`components.${i}.period_field`] ?? fieldErrors[`components.${i}`] ?? null
  const move = (i: number, by: number) => {
    const next = [...items]
    const [x] = next.splice(i, 1)
    next.splice(i + by, 0, x!)
    setItems(next)
  }
  const set = (i: number, patch: Partial<Item>) => setItems(items.map((x, j) => (j === i ? { ...x, ...patch } : x)))
  const title = dashboard ? t('dashboards.edit_title', { name: dashboard.name }) : t('dashboards.new_title')
  return (
    <section aria-labelledby="dashboard-editor-title">
      <Form
        validationErrors={fieldErrors}
        onSubmit={(e) => {
          e.preventDefault()
          save.mutate(false)
        }}
      >
        <div className={ui.toolbar}>
          <h1 id="dashboard-editor-title" className={styles.heading}>
            {title}
          </h1>
          <div className={ui.rowActions}>
            <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={save.isPending}>
              {t('dashboards.save')}
            </SubmitButton>
            <Button className={ui.button} onPress={() => void navigate(dashboard ? `/dashboards/${dashboard.id}` : '/dashboards')}>
              {t('common.cancel')}
            </Button>
          </div>
        </div>
        {conflict ? <ConflictAlert onReload={onReload} onOverwrite={() => save.mutate(true)} /> : <ProblemAlert error={save.error} listErrors />}
        <div className={styles.editor}>
          <fieldset className={styles.section}>
            <legend>{t('dashboards.section_basics')}</legend>
            <TextField name="name" isRequired maxLength={100} className={ui.field} value={name} onChange={setName}>
              <Label>{t('dashboards.name')}</Label>
              <Input />
              <FieldError className={ui.fieldError} />
            </TextField>
            <TextField name="description" maxLength={500} className={ui.field} value={description} onChange={setDescription}>
              <Label>{t('reports.description')}</Label>
              <TextArea rows={2} />
              <FieldError className={ui.fieldError} />
            </TextField>
            {dashboard ? (
              <p className={ui.hint}>{t('dashboards.visibility_fixed', { visibility: dashboard.visibility })}</p>
            ) : (
              <RadioGroup className={ui.field} value={visibility} onChange={(v) => setVisibility(v as Visibility)}>
                <Label>{t('dashboards.visibility_label')}</Label>
                <Radio value="private" className={ui.radio}>
                  {t('reports.visibility', { visibility: 'private' })}
                </Radio>
                {share ? (
                  <Radio value="team" className={ui.radio} isDisabled={!candidates.length}>
                    {t('reports.visibility', { visibility: 'team' })}
                  </Radio>
                ) : null}
                {admin ? (
                  <Radio value="company" className={ui.radio}>
                    {t('reports.visibility', { visibility: 'company' })}
                  </Radio>
                ) : null}
              </RadioGroup>
            )}
            {!dashboard && visibility === 'team' ? <Choice label={t('reports.team')} value={teamId} onChange={setTeamChoice} options={candidates.map((x) => ({ id: x.id, label: x.name }))} error={fieldErrors.team_id ?? null} isDisabled={!admin} /> : null}
          </fieldset>
          <fieldset className={styles.section}>
            <legend>{t('dashboards.section_components')}</legend>
            <p className={ui.hint}>{t('dashboards.components_hint')}</p>
            {fieldErrors.components ? <p className={styles.error}>{fieldErrors.components}</p> : null}
            {reports.isPending || catalog.isPending ? <Skeleton lines={3} label={t('common.loading')} /> : null}
            <ol className={styles.componentList}>
              {items.map((item, i) => {
                const r = reportOf(item.report_id)
                const entity = catalog.data?.entities.find((e) => e.entity === r?.definition.entity)
                const dated = (entity?.fields ?? []).filter((f) => (f.operators as string[]).includes('in_period'))
                const label = reportName(item.report_id)
                return (
                  <li key={item.key}>
                    <ItemRow error={errOf(i)}>
                      <span className={styles.componentName}>
                        {label}
                        {r ? <span className={ui.hint}> · {entityLabel(t, r.definition.entity)}</span> : null}
                      </span>
                      <Choice label={t('dashboards.width_label')} value={String(item.w)} onChange={(k) => set(i, { w: Number(k) })} options={WIDTHS.map((w) => ({ id: String(w), label: t('dashboards.width', { w }) }))} />
                      <Choice label={t('dashboards.height_label')} value={String(item.h)} onChange={(k) => set(i, { h: Number(k) })} options={HEIGHTS.map((h) => ({ id: String(h), label: t('dashboards.height', { h }) }))} />
                      {entity ? (
                        <Choice
                          label={t('dashboards.period_field')}
                          value={item.period_field === undefined ? DEFAULT_PERIOD : item.period_field === null ? NO_PERIOD : item.period_field}
                          onChange={(k) => {
                            const next = { ...item }
                            if (k === DEFAULT_PERIOD) delete next.period_field
                            else next.period_field = k === NO_PERIOD ? null : k
                            setItems(items.map((x, j) => (j === i ? next : x)))
                          }}
                          options={[
                            { id: DEFAULT_PERIOD, label: t('dashboards.period_default', { field: entity.dashboard_filters?.period ? fieldLabel(t, entity.entity, entity.dashboard_filters.period) : '' }) },
                            { id: NO_PERIOD, label: t('dashboards.period_none') },
                            ...dated.map((f) => ({ id: f.key, label: fieldLabel(t, entity.entity, f.key) })),
                          ]}
                        />
                      ) : null}
                      <span className={ui.rowActions}>
                        <Button className={ui.button} isDisabled={i === 0} onPress={() => move(i, -1)} aria-label={t('dashboards.move_up', { name: label })}>
                          ↑
                        </Button>
                        <Button className={ui.button} isDisabled={i === items.length - 1} onPress={() => move(i, 1)} aria-label={t('dashboards.move_down', { name: label })}>
                          ↓
                        </Button>
                        <Button className={ui.button} onPress={() => setItems(items.filter((_, j) => j !== i))} aria-label={t('reports.remove_named', { name: label })}>
                          {t('reports.remove')}
                        </Button>
                      </span>
                    </ItemRow>
                  </li>
                )
              })}
            </ol>
            {items.length === 0 ? <p className={styles.muted}>{t('dashboards.no_components_yet')}</p> : null}
            <div className={styles.addRow}>
              <Choice label={t('dashboards.add_report')} value={adding} onChange={setAdding} options={offered.map((r) => ({ id: r.id, label: localized(r.name, r.name_translations, i18n.locale) }))} placeholder={t('dashboards.add_report_placeholder')} />
              <Button
                className={ui.button}
                isDisabled={!adding}
                onPress={() => {
                  if (!adding) return
                  const r = reportOf(adding)
                  const metric = r?.definition.display?.type === 'metric'
                  setItems([...items, { key: crypto.randomUUID(), report_id: adding, w: metric ? 4 : 6, h: metric ? 1 : 2 }])
                  setAdding(null)
                }}
              >
                {t('dashboards.add_component')}
              </Button>
            </div>
            {!offered.length && !reports.isPending ? <p className={ui.hint}>{t('dashboards.no_reports', { visibility: audience })}</p> : null}
          </fieldset>
          <fieldset className={styles.section}>
            <legend>{t('dashboards.section_filter')}</legend>
            <p className={ui.hint}>{t('dashboards.filter_hint')}</p>
            <DashboardFilterFields value={filter} onChange={setFilter} />
            {fieldErrors['filter.team_id'] ? <p className={styles.error}>{fieldErrors['filter.team_id']}</p> : null}
          </fieldset>
        </div>
      </Form>
    </section>
  )
}
