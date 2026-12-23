import { useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Button, Cell, Checkbox, Column, Form, Input, Label, ListBox, ListBoxItem, Popover, Row, Select, SelectValue, Table, TableBody, TableHeader, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { Pipeline, PipelineWrite } from '../../api/types'
import { usePipelines } from '../../api/hooks'
import { localized, useI18n, useT } from '../../i18n/I18n'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { EmptyState } from '../../components/EmptyState'
import { ConflictAlert } from '../../components/ConflictAlert'
import { NotFound } from '../../components/NotFound'
import { GATE_TYPES, pipelineIssues, toPipelineWrite, type DraftStage, type GateType } from './pipelineRules'
import { Changed } from './ChangedCell'
import ui from '../../components/ui.module.css'
import styles from './Settings.module.css'
import { SubmitButton } from '../../components/SubmitButton'

const CATEGORIES: DraftStage['forecast_category'][] = ['pipeline', 'best_case', 'commit', 'omitted', 'closed']

// Seznam pipeline (UX 12, ADR-54).
export function PipelinesPage() {
  const t = useT()
  const { locale } = useI18n()
  const { pipelines, isPending, error } = usePipelines()
  return (
    <section aria-labelledby="pipelines-title">
      <div className={ui.toolbar}>
        <h2 id="pipelines-title">{t('settings.pipelines')}</h2>
        <Link to="/settings/pipelines/new" className={`${ui.button} ${ui.primary}`}>
          {t('pipelines.create')}
        </Link>
      </div>
      {isPending ? (
        <Skeleton label={t('common.loading')} />
      ) : error ? (
        <ProblemAlert error={error} />
      ) : !pipelines.length ? (
        <EmptyState text={t('pipelines.empty')} />
      ) : (
        <div className={ui.tableContainer}>
          <Table aria-labelledby="pipelines-title" className={ui.table}>
            <TableHeader>
              <Column isRowHeader>{t('pipelines.field_name')}</Column>
              <Column>{t('pipelines.field_stages')}</Column>
              <Column>{t('mail.changed')}</Column>
            </TableHeader>
            <TableBody items={pipelines} dependencies={[locale]}>
              {(p) => (
                <Row id={p.id} href={`/settings/pipelines/${p.id}`}>
                  <Cell>{localized(p.name, p.name_translations, locale)}</Cell>
                  <Cell>
                    {[...p.stages]
                      .filter((s) => !s.archived)
                      .sort((a, b) => a.order - b.order)
                      .map((s) => localized(s.name, s.name_translations, locale))
                      .join(' → ')}
                  </Cell>
                  <Cell>
                    <Changed by={p.changed_by} at={p.changed_at} />
                  </Cell>
                </Row>
              )}
            </TableBody>
          </Table>
        </div>
      )}
    </section>
  )
}

const fromPipeline = (p: Pipeline): DraftStage[] =>
  [...p.stages]
    .sort((a, b) => a.order - b.order)
    .map((s) => ({
      key: s.id,
      id: s.id,
      name: s.name,
      probability: s.probability,
      forecast_category: s.forecast_category,
      is_won: !!s.is_won,
      is_lost: !!s.is_lost,
      archived: !!s.archived,
      gates: (s.gates ?? []).map((g) => g.process_type as GateType),
    }))

let counter = 0
const blank = (over: Partial<DraftStage> = {}): DraftStage => ({ key: `new-${++counter}`, name: '', probability: 0.1, forecast_category: 'pipeline', is_won: false, is_lost: false, archived: false, gates: [], ...over })

// Editor pipeline (UX 12, ADR-54, ADR-72, ADR-87). Pravidla hlídá hned při úpravách. Fázi, která už v pipeline je,
// nejde odebrat, jen archivovat, protože na ní mohou být obchody.
export function PipelineEditorPage() {
  const { id } = useParams<{ id: string }>()
  const t = useT()
  const { pipelines, isPending } = usePipelines()
  if (isPending) return <Skeleton lines={6} label={t('common.loading')} />
  if (id === 'new') return <PipelineEditor />
  const pipeline = pipelines.find((p) => p.id === id)
  return pipeline ? <PipelineEditor key={`${pipeline.id}-${pipeline.version}`} pipeline={pipeline} /> : <NotFound />
}

function PipelineEditor({ pipeline }: { pipeline?: Pipeline }) {
  const t = useT()
  const api = useApi()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [name, setName] = useState(pipeline?.name ?? '')
  const [stages, setStages] = useState<DraftStage[]>(() =>
    pipeline
      ? fromPipeline(pipeline)
      : [
          blank({ name: t('pipelines.default_first') }),
          blank({ name: t('pipelines.default_won'), probability: 1, forecast_category: 'closed', is_won: true }),
          blank({ name: t('pipelines.default_lost'), probability: 0, forecast_category: 'closed', is_lost: true }),
        ],
  )
  const issues = pipelineIssues(stages)
  const idempotencyKey = useRef(crypto.randomUUID())
  const save = useMutation({
    mutationFn: (body: PipelineWrite) =>
      pipeline ? api.put<Pipeline>(`/v1/pipelines/${pipeline.id}`, body, { ifMatch: pipeline.version ?? 1 }) : api.post<Pipeline>('/v1/pipelines', body, { idempotencyKey: idempotencyKey.current }),
    onSuccess: async (saved) => {
      idempotencyKey.current = crypto.randomUUID()
      await queryClient.invalidateQueries({ queryKey: ['pipelines'] })
      navigate(`/settings/pipelines/${saved.id}`, { replace: true })
    },
  })
  const conflict = save.error instanceof ApiError && save.error.status === 412
  const update = (key: string, change: Partial<DraftStage>) => setStages((all) => all.map((s) => (s.key === key ? { ...s, ...change } : s)))
  const moveBy = (index: number, delta: number) =>
    setStages((all) => {
      const next = [...all]
      const [item] = next.splice(index, 1)
      next.splice(index + delta, 0, item!)
      return next
    })

  return (
    <section aria-labelledby="pipeline-title">
      <p>
        <Link to="/settings/pipelines">{t('pipelines.back')}</Link>
      </p>
      <h2 id="pipeline-title">{pipeline ? t('pipelines.edit_title', { name: pipeline.name }) : t('pipelines.create')}</h2>
      {pipeline ? <p className={ui.hint}>{t('pipelines.edit_hint')}</p> : null}
      {conflict ? (
        <ConflictAlert
          onReload={() => {
            save.reset()
            void queryClient.invalidateQueries({ queryKey: ['pipelines'] })
          }}
        />
      ) : (
        <ProblemAlert error={save.error} listErrors />
      )}
      <Form
        onSubmit={(e) => {
          e.preventDefault()
          if (!issues.length) save.mutate(toPipelineWrite(name, pipeline?.team_id, stages))
        }}
      >
        <TextField value={name} onChange={setName} isRequired maxLength={200} className={ui.field}>
          <Label>{t('pipelines.field_name')}</Label>
          <Input />
        </TextField>
        <h3>{t('pipelines.field_stages')}</h3>
        <ol className={styles.stages}>
          {stages.map((s, i) => {
            const label = s.name || t('pipelines.stage_n', { n: i + 1 })
            return (
              <li key={s.key} className={styles.stage} aria-label={label}>
                <TextField value={s.name} onChange={(v) => update(s.key, { name: v })} isRequired maxLength={100} className={ui.field}>
                  <Label>{t('pipelines.stage_name')}</Label>
                  <Input />
                </TextField>
                <TextField
                  value={String(Math.round(s.probability * 100))}
                  onChange={(v) => /^\d{0,3}$/.test(v) && update(s.key, { probability: Math.min(100, Number(v || 0)) / 100 })}
                  className={ui.field}
                >
                  <Label>{t('pipelines.stage_probability')}</Label>
                  <Input inputMode="numeric" />
                </TextField>
                <Select selectedKey={s.forecast_category} onSelectionChange={(k) => update(s.key, { forecast_category: k as DraftStage['forecast_category'] })} className={ui.field}>
                  <Label>{t('deals.field_forecast')}</Label>
                  <Button>
                    <SelectValue />
                  </Button>
                  <Popover className={ui.popover}>
                    <ListBox className={ui.listBox}>
                      {CATEGORIES.map((c) => (
                        <ListBoxItem key={c} id={c} className={ui.option}>
                          {t('deals.forecast', { category: c })}
                        </ListBoxItem>
                      ))}
                    </ListBox>
                  </Popover>
                </Select>
                <Button className={ui.button} isDisabled={i === 0} onPress={() => moveBy(i, -1)} aria-label={t('pipelines.move_up', { name: label })}>
                  ↑
                </Button>
                <Button className={ui.button} isDisabled={i === stages.length - 1} onPress={() => moveBy(i, 1)} aria-label={t('pipelines.move_down', { name: label })}>
                  ↓
                </Button>
                {s.id ? (
                  <span />
                ) : (
                  <Button className={ui.button} onPress={() => setStages((all) => all.filter((x) => x.key !== s.key))} aria-label={t('pipelines.remove', { name: label })}>
                    ✕
                  </Button>
                )}
                <div className={styles.stageFlags}>
                  <Checkbox
                    className={ui.checkbox}
                    isSelected={s.is_won}
                    onChange={(v) => update(s.key, v ? { is_won: true, is_lost: false, probability: 1, forecast_category: 'closed' } : { is_won: false })}
                  >
                    {t('pipelines.won')}
                  </Checkbox>
                  <Checkbox
                    className={ui.checkbox}
                    isSelected={s.is_lost}
                    onChange={(v) => update(s.key, v ? { is_lost: true, is_won: false, probability: 0, forecast_category: 'closed', gates: [] } : { is_lost: false })}
                  >
                    {t('pipelines.lost')}
                  </Checkbox>
                  {s.id ? (
                    <Checkbox className={ui.checkbox} isSelected={s.archived} onChange={(v) => update(s.key, { archived: v })}>
                      {t('pipelines.archived')}
                    </Checkbox>
                  ) : null}
                  {!s.is_lost
                    ? GATE_TYPES.map((g) => (
                        <Checkbox
                          key={g}
                          className={ui.checkbox}
                          isSelected={s.gates.includes(g)}
                          onChange={(v) => update(s.key, { gates: v ? [...s.gates, g] : s.gates.filter((x) => x !== g) })}
                        >
                          {t('pipelines.gate', { type: g })}
                        </Checkbox>
                      ))
                    : null}
                </div>
              </li>
            )
          })}
        </ol>
        <Button className={ui.button} onPress={() => setStages((all) => [...all.filter((s) => !s.is_won && !s.is_lost), blank(), ...all.filter((s) => s.is_won || s.is_lost)])}>
          {t('pipelines.add_stage')}
        </Button>
        {/* Oblast stavu je v DOM stále, aby čtečka oznámila nově přidané problémy. Role status na seznamu by mu vzala sémantiku seznamu. */}
        <div role="status">
          {issues.length ? (
            <ul className={styles.issues}>
              {issues.map((i) => (
                <li key={i}>{t('pipelines.issue', { issue: i })}</li>
              ))}
            </ul>
          ) : null}
        </div>
        <div className={ui.actions}>
          <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={save.isPending || issues.length > 0}>
            {t('common.save')}
          </SubmitButton>
        </div>
      </Form>
    </section>
  )
}
