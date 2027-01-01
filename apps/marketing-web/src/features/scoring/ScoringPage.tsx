import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from 'react-router'
import { useApi, useSession } from '../../api/ApiContext'
import { ApiError, type Schemas } from '../../api/client'
import { Btn, Empty, Field, FormDialog, Loading, PageHeader, ProblemAlert } from '../../components/ui'
import { useI18n } from '../../i18n/I18n'
import { SelectField } from '../templates/fields'
import { DISQUALIFIED_ACTIONS, HANDOVER_STATES, THRESHOLD_KEYS } from './scoringModel'

// Skórování (ADR-319): přehled jen s počty a stavem polí v CRM, pravidla bodů, prahy a další politiky skórování
// a přepočet skóre. Údaje jednotlivých odběratelů tu nejsou, jsou na detailu odběratele s auditem (ADR-312).
export function ScoringPage() {
  const api = useApi()
  const session = useSession()
  const i18n = useI18n()
  const { t } = i18n
  const navigate = useNavigate()
  const overview = useQuery({ queryKey: ['scoring-overview'], queryFn: () => api.get<Schemas['ScoringOverview']>('/v1/scoring/overview') })
  const rules = useQuery({ queryKey: ['scoring-rules'], queryFn: () => api.get<{ items: Schemas['ScoringRule'][] }>('/v1/scoring/rules') })
  const o = overview.data
  return (
    <>
      <PageHeader title={t('web.scoring.title')} actions={session.can('mk:scoring:write') ? <Btn onPress={() => void navigate('/scoring/rules/new')}>{t('web.scoring.new_rule')}</Btn> : null} />
      <p className="hint">{t('web.scoring.intro')}</p>
      <ProblemAlert error={overview.error ?? rules.error} />
      {o ? (
        <section className="panel" aria-labelledby="scoring-overview">
          <h2 id="scoring-overview">{t('web.scoring.overview')}</h2>
          <dl className="facts">
            <dt>{t('web.scoring.threshold')}</dt>
            <dd>{i18n.number(o.mql_threshold)}</dd>
            <dt>{t('web.scoring.band_zero')}</dt>
            <dd>{i18n.number(o.bands.zero)}</dd>
            <dt>{t('web.scoring.band_below_half')}</dt>
            <dd>{i18n.number(o.bands.below_half)}</dd>
            <dt>{t('web.scoring.band_below_threshold')}</dt>
            <dd>{i18n.number(o.bands.below_threshold)}</dd>
            <dt>{t('web.scoring.band_at_or_above')}</dt>
            <dd>{i18n.number(o.bands.at_or_above)}</dd>
            <dt>{t('web.scoring.handed_over_30d')}</dt>
            <dd>{i18n.number(o.handed_over_30d)}</dd>
          </dl>
          <h3>{t('web.scoring.handovers')}</h3>
          <dl className="facts">
            {HANDOVER_STATES.map((s) => (
              <div key={s} className="fact">
                <dt>{t(`web.handover_state.${s}`)}</dt>
                <dd>{i18n.number(o.handovers[s])}</dd>
              </div>
            ))}
          </dl>
          {Object.keys(o.blocked_codes).length ? (
            <ul className="plain">
              {Object.entries(o.blocked_codes).map(([code, count]) => (
                <li key={code}>{t('web.scoring.blocked_code_count', { reason: t(`web.handover_code.${code}`), count, value: i18n.number(count) })}</li>
              ))}
            </ul>
          ) : null}
          <h3>{t('web.scoring.crm_fields')}</h3>
          {o.crm_connected ? null : <p className="hint">{t('web.scoring.crm_not_connected')}</p>}
          <div className="table-wrap" role="region" tabIndex={0} aria-label={t('web.scoring.crm_fields')}>
            <table>
              <thead>
                <tr>
                  <th scope="col">{t('web.scoring.crm_entity')}</th>
                  <th scope="col">{t('web.scoring.crm_field_score')}</th>
                  <th scope="col">{t('web.scoring.crm_field_status')}</th>
                </tr>
              </thead>
              <tbody>
                {(['contact', 'lead'] as const).map((e) => (
                  <tr key={e}>
                    <th scope="row">{t(`web.crm_entity.${e}`)}</th>
                    <td>{t(`web.crm_field_status.${o.crm_fields[e].score}`)}</td>
                    <td>{t(`web.crm_field_status.${o.crm_fields[e].status}`)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : overview.isPending ? (
        <Loading />
      ) : null}
      <section className="panel" aria-labelledby="scoring-rules">
        <h2 id="scoring-rules">{t('web.scoring.rules')}</h2>
        {rules.isPending ? (
          <Loading />
        ) : !rules.data?.items.length ? (
          <Empty text={t('web.scoring.rules_empty')} />
        ) : (
          <div className="table-wrap" role="region" tabIndex={0} aria-label={t('web.scoring.rules_table')}>
            <table>
              <thead>
                <tr>
                  <th scope="col">{t('web.scoring.rule_name')}</th>
                  <th scope="col">{t('web.scoring.event')}</th>
                  <th scope="col">{t('web.scoring.points')}</th>
                  <th scope="col">{t('web.scoring.status')}</th>
                </tr>
              </thead>
              <tbody>
                {rules.data.items.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <Link to={`/scoring/rules/${r.id}`}>{r.name}</Link>
                    </td>
                    <td>{t(`web.scoring_event.${r.definition.event}`)}</td>
                    <td>{r.definition.cap ? t('web.scoring.points_capped', { points: r.definition.points, cap: r.definition.cap.points, days: r.definition.cap.days }) : i18n.number(r.definition.points)}</td>
                    <td>{t(`web.mapping_status.${r.status}`)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {session.can('mk:settings:read') ? <Thresholds /> : null}
      <Recalculations />
    </>
  )
}

// Prahy a politiky skórování (ADR-311). Změna platí pro další události, zpětně nic nepřepočítá, to dělá přepočet.
function Thresholds() {
  const api = useApi()
  const session = useSession()
  const i18n = useI18n()
  const { t } = i18n
  const client = useQueryClient()
  const q = useQuery({ queryKey: ['policies'], queryFn: () => api.get<Schemas['Policies']>('/v1/settings/policies') })
  const [values, setValues] = useState<Record<string, string>>({})
  const [action, setAction] = useState<string>('reset_and_stop')
  const [reason, setReason] = useState('')
  const [saved, setSaved] = useState(false)
  useEffect(() => {
    if (!q.data) return
    const v = q.data.values as Record<string, unknown>
    setValues(Object.fromEntries(THRESHOLD_KEYS.map((k) => [k, i18n.decimalInput(String(v[k]))])))
    setAction(String(v.score_disqualified_action))
  }, [q.data, i18n])
  const save = useMutation({
    mutationFn: () => {
      const current = q.data!.values as Record<string, unknown>
      const changed: Record<string, unknown> = {}
      for (const k of THRESHOLD_KEYS) {
        const parsed = i18n.parseDecimal(values[k] ?? '', { maxFraction: 0 })
        const n = parsed === null ? Number.NaN : Number(parsed)
        if (n !== current[k]) changed[k] = n
      }
      if (action !== current.score_disqualified_action) changed.score_disqualified_action = action
      return api.patch<Schemas['Policies']>('/v1/settings/policies', { values: changed, reason }, { ifMatch: q.data!.version })
    },
    onSuccess: (data) => {
      client.setQueryData(['policies'], data)
      void client.invalidateQueries({ queryKey: ['scoring-overview'] })
      setReason('')
      setSaved(true)
    },
  })
  const admin = session.can('mk:settings:admin')
  const errors = save.error instanceof ApiError ? save.error.fieldErrors() : {}
  if (q.isPending) return <Loading />
  const defaults = (q.data?.defaults ?? {}) as Record<string, unknown>
  return (
    <section aria-labelledby="scoring-thresholds" className="panel">
      <h2 id="scoring-thresholds">{t('web.scoring.thresholds')}</h2>
      <p className="hint">{t('web.scoring.thresholds_hint')}</p>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          setSaved(false)
          save.mutate()
        }}
      >
        <div className="grid">
          {THRESHOLD_KEYS.map((k) => (
            <Field
              key={k}
              label={t(`web.policy.${k}`)}
              name={k}
              inputMode="numeric"
              value={values[k] ?? ''}
              isReadOnly={!admin}
              onChange={(v) => setValues((s) => ({ ...s, [k]: v }))}
              description={t('web.settings.policy_default', { value: i18n.number(String(defaults[k])) })}
              {...(errors[`values.${k}`] ? { error: errors[`values.${k}`] } : {})}
            />
          ))}
        </div>
        <SelectField<string> label={t('web.policy.score_disqualified_action')} value={action} isDisabled={!admin} options={DISQUALIFIED_ACTIONS.map((a) => ({ value: a, label: t(`web.disqualified_action.${a}`) }))} onChange={setAction} />
        {admin ? (
          <>
            <Field label={t('web.settings.reason')} name="scoring-reason" value={reason} onChange={setReason} isRequired />
            <div className="actions">
              <Btn type="submit" isDisabled={save.isPending}>
                {t('web.common.save')}
              </Btn>
            </div>
          </>
        ) : null}
        <p role="status" className="status">
          {saved ? t('web.settings.saved') : ''}
        </p>
        <ProblemAlert error={save.error} />
      </form>
    </section>
  )
}

// Přepočet skóre z historie s aktuálním poločasem a vyhodnocením prahu (ADR-311). Spuštění potvrzuje dialog s dopadem.
function Recalculations() {
  const api = useApi()
  const session = useSession()
  const i18n = useI18n()
  const { t } = i18n
  const client = useQueryClient()
  const [confirm, setConfirm] = useState(false)
  const q = useQuery({ queryKey: ['score-recalculations'], queryFn: () => api.get<{ items: Schemas['ScoreRecalculation'][] }>('/v1/scoring/recalculations') })
  const start = useMutation({
    mutationFn: () => api.post<Schemas['ScoreRecalculation']>('/v1/scoring/recalculations', undefined),
    onSuccess: () => {
      setConfirm(false)
      void client.invalidateQueries({ queryKey: ['score-recalculations'] })
    },
  })
  return (
    <section className="panel" aria-labelledby="score-recalculations">
      <h2 id="score-recalculations">{t('web.scoring.recalculations')}</h2>
      <p className="hint">{t('web.scoring.recalculations_hint')}</p>
      <ProblemAlert error={q.error} />
      {q.data && !q.data.items.length ? <Empty text={t('web.scoring.recalculations_empty')} /> : null}
      {q.data?.items.length ? (
        <ul className="plain">
          {q.data.items.map((r) => (
            <li key={r.id}>{t('web.scoring.recalculation_line', { at: i18n.dateTime(r.requested_at), status: t(`web.recalc_state.${r.status === 'completed' ? 'done' : r.status}`), subscribers: i18n.number(r.counts.subscribers), changed: i18n.number(r.counts.changed), handovers: i18n.number(r.counts.handovers) })}</li>
          ))}
        </ul>
      ) : null}
      {session.can('mk:scoring:write') ? (
        <Btn variant="secondary" onPress={() => setConfirm(true)}>
          {t('web.scoring.recalculate')}
        </Btn>
      ) : null}
      <FormDialog title={t('web.scoring.recalculate_title')} isOpen={confirm} onOpenChange={setConfirm}>
        <p>{t('web.scoring.recalculate_text')}</p>
        <ProblemAlert error={start.error} />
        <div className="actions">
          <Btn isDisabled={start.isPending} onPress={() => start.mutate()}>
            {t('web.scoring.recalculate_confirm')}
          </Btn>
          <Btn variant="secondary" onPress={() => setConfirm(false)}>
            {t('web.common.cancel')}
          </Btn>
        </div>
      </FormDialog>
    </section>
  )
}
