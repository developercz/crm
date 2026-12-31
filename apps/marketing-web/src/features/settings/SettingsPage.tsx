import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useApi, useSession } from '../../api/ApiContext'
import { ApiError, type Schemas } from '../../api/client'
import { Btn, Empty, Field, Loading, PageHeader, ProblemAlert } from '../../components/ui'
import { useI18n } from '../../i18n/I18n'

// Nastavení: povolené původy formulářů (ADR-231) a politiky tenanta s výchozí hodnotou (CLAUDE.md).
export function SettingsPage() {
  const { t } = useI18n()
  return (
    <>
      <PageHeader title={t('web.settings.title')} />
      <Origins />
      <Policies />
    </>
  )
}

function Origins() {
  const api = useApi()
  const session = useSession()
  const { t } = useI18n()
  const client = useQueryClient()
  const q = useQuery({ queryKey: ['origins'], queryFn: () => api.get<{ items: Schemas['AllowedOrigin'][] }>('/v1/settings/allowed-origins') })
  const [origin, setOrigin] = useState('')
  const add = useMutation({
    mutationFn: () => api.post('/v1/settings/allowed-origins', { origin }),
    onSuccess: () => {
      setOrigin('')
      void client.invalidateQueries({ queryKey: ['origins'] })
    },
  })
  const remove = useMutation({ mutationFn: (id: string) => api.delete(`/v1/settings/allowed-origins/${id}`), onSuccess: () => void client.invalidateQueries({ queryKey: ['origins'] }) })
  const admin = session.can('mk:settings:admin')
  const errors = add.error instanceof ApiError ? add.error.fieldErrors() : {}
  return (
    <section aria-labelledby="origins-title" className="panel">
      <h2 id="origins-title">{t('web.settings.origins_title')}</h2>
      <p className="hint">{t('web.settings.origins_hint')}</p>
      {q.isPending ? (
        <Loading />
      ) : !q.data?.items.length ? (
        <Empty text={t('web.settings.origins_empty')} />
      ) : (
        <ul className="plain-list">
          {q.data.items.map((o) => (
            <li key={o.id}>
              <code>{o.origin}</code>
              {admin ? (
                <Btn variant="secondary" onPress={() => remove.mutate(o.id)} aria-label={t('web.settings.origin_remove_for', { origin: o.origin })}>
                  {t('web.settings.origin_remove')}
                </Btn>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {admin ? (
        <form
          className="toolbar"
          onSubmit={(e) => {
            e.preventDefault()
            add.mutate()
          }}
        >
          <Field label={t('web.settings.origin')} name="origin" value={origin} onChange={setOrigin} isRequired description={t('web.settings.origin_hint')} {...(errors.origin ? { error: errors.origin } : {})} />
          <Btn type="submit" isDisabled={add.isPending}>
            {t('web.settings.origin_add')}
          </Btn>
        </form>
      ) : null}
      <ProblemAlert error={add.error && !errors.origin ? add.error : remove.error} />
    </section>
  )
}

const POLICY_KEYS = ['double_opt_in_ttl_hours', 'double_opt_in_max_per_address_per_day', 'pending_subscriber_retention_days', 'form_min_fill_seconds', 'form_pow_difficulty', 'form_quota_per_ip_per_minute', 'crm_reconciliation_interval_hours', 'soft_bounce_suppress_after', 'crm_attribute_recalculations_per_day', 'erasure_request_due_days'] as const

function Policies() {
  const api = useApi()
  const session = useSession()
  const i18n = useI18n()
  const { t } = i18n
  const client = useQueryClient()
  const q = useQuery({ queryKey: ['policies'], queryFn: () => api.get<Schemas['Policies']>('/v1/settings/policies') })
  const [values, setValues] = useState<Record<string, string>>({})
  const [reason, setReason] = useState('')
  const [saved, setSaved] = useState(false)
  useEffect(() => {
    if (q.data) setValues(Object.fromEntries(POLICY_KEYS.map((k) => [k, i18n.decimalInput(String((q.data.values as Record<string, unknown>)[k]))])))
  }, [q.data, i18n])
  const save = useMutation({
    mutationFn: () => {
      const changed: Record<string, number> = {}
      for (const k of POLICY_KEYS) {
        const parsed = i18n.parseDecimal(values[k] ?? '', { maxFraction: 0 })
        const n = parsed === null ? Number.NaN : Number(parsed)
        if (n !== (q.data!.values as Record<string, unknown>)[k]) changed[k] = n
      }
      return api.patch<Schemas['Policies']>('/v1/settings/policies', { values: changed, reason }, { ifMatch: q.data!.version })
    },
    onSuccess: (data) => {
      client.setQueryData(['policies'], data)
      setReason('')
      setSaved(true)
    },
  })
  const admin = session.can('mk:settings:admin')
  const errors = save.error instanceof ApiError ? save.error.fieldErrors() : {}
  if (q.isPending) return <Loading />
  return (
    <section aria-labelledby="policies-title" className="panel">
      <h2 id="policies-title">{t('web.settings.policies_title')}</h2>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          setSaved(false)
          save.mutate()
        }}
      >
        <div className="grid">
          {POLICY_KEYS.map((k) => (
            <Field
              key={k}
              label={t(`web.policy.${k}`)}
              name={k}
              value={values[k] ?? ''}
              onChange={(v) => setValues((s) => ({ ...s, [k]: v }))}
              description={t('web.settings.policy_default', { value: i18n.number(String((q.data!.defaults as Record<string, unknown>)[k])) })}
              {...(errors[`values.${k}`] ? { error: errors[`values.${k}`] } : {})}
            />
          ))}
        </div>
        {admin ? (
          <>
            <Field label={t('web.settings.reason')} name="reason" value={reason} onChange={setReason} isRequired />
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
