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
      <SenderIdentity />
      <ImageHosts />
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

const POLICY_KEYS = ['double_opt_in_ttl_hours', 'double_opt_in_max_per_address_per_day', 'pending_subscriber_retention_days', 'form_min_fill_seconds', 'form_pow_difficulty', 'form_quota_per_ip_per_minute', 'crm_reconciliation_interval_hours', 'soft_bounce_suppress_after', 'template_max_blocks', 'template_version_retention_days', 'template_test_sends_per_user_per_day', 'crm_attribute_recalculations_per_day', 'erasure_request_due_days'] as const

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

// Identifikace odesílatele v patičce každé obchodní zprávy (ADR-260). Bez ní nejde šablonu testovacím e-mailem poslat.
function SenderIdentity() {
  const api = useApi()
  const session = useSession()
  const { t } = useI18n()
  const client = useQueryClient()
  const q = useQuery({ queryKey: ['sender-identity'], queryFn: () => api.get<Schemas['SenderIdentity']>('/v1/settings/sender-identity') })
  const [form, setForm] = useState({ legal_name: '', address: '', registration: '' })
  const [saved, setSaved] = useState(false)
  useEffect(() => {
    if (q.data) setForm({ legal_name: q.data.legal_name ?? '', address: q.data.address ?? '', registration: q.data.registration ?? '' })
  }, [q.data])
  const save = useMutation({
    mutationFn: () => api.put<Schemas['SenderIdentity']>('/v1/settings/sender-identity', { legal_name: form.legal_name, address: form.address, registration: form.registration.trim() || null }, { ifMatch: q.data!.version }),
    onSuccess: (data) => {
      client.setQueryData(['sender-identity'], data)
      setSaved(true)
    },
  })
  const admin = session.can('mk:settings:admin')
  const errors = save.error instanceof ApiError ? save.error.fieldErrors() : {}
  if (q.isPending) return <Loading />
  const set = (k: keyof typeof form) => (v: string) => setForm((f) => ({ ...f, [k]: v }))
  return (
    <section aria-labelledby="identity-title" className="panel">
      <h2 id="identity-title">{t('web.settings.identity_title')}</h2>
      <p className="hint">{t('web.settings.identity_hint')}</p>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          setSaved(false)
          save.mutate()
        }}
      >
        <Field label={t('web.settings.identity_legal_name')} name="legal_name" value={form.legal_name} onChange={set('legal_name')} isRequired isReadOnly={!admin} {...(errors.legal_name ? { error: errors.legal_name } : {})} />
        <Field label={t('web.settings.identity_address')} name="address" value={form.address} onChange={set('address')} isRequired isReadOnly={!admin} {...(errors.address ? { error: errors.address } : {})} />
        <Field label={t('web.settings.identity_registration')} name="registration" value={form.registration} onChange={set('registration')} isReadOnly={!admin} description={t('web.settings.identity_registration_hint')} />
        {admin ? (
          <div className="actions">
            <Btn type="submit" isDisabled={save.isPending}>
              {t('web.settings.identity_save')}
            </Btn>
          </div>
        ) : null}
        <p role="status" className="status">
          {saved ? t('web.settings.identity_saved') : ''}
        </p>
        <ProblemAlert error={save.error && !Object.keys(errors).length ? save.error : null} />
      </form>
    </section>
  )
}

// Domény obrázků šablon (politika template_image_hosts, ADR-259). Jedna doména na řádek.
function ImageHosts() {
  const api = useApi()
  const session = useSession()
  const { t } = useI18n()
  const client = useQueryClient()
  const q = useQuery({ queryKey: ['policies'], queryFn: () => api.get<Schemas['Policies']>('/v1/settings/policies') })
  const current = ((q.data?.values as Record<string, unknown> | undefined)?.template_image_hosts as string[] | undefined) ?? []
  const [text, setText] = useState('')
  const [reason, setReason] = useState('')
  const [saved, setSaved] = useState(false)
  useEffect(() => setText(current.join('\n')), [q.data])
  const save = useMutation({
    mutationFn: () => api.patch<Schemas['Policies']>('/v1/settings/policies', { values: { template_image_hosts: [...new Set(text.split('\n').map((h) => h.trim().toLowerCase()).filter(Boolean))] }, reason }, { ifMatch: q.data!.version }),
    onSuccess: (data) => {
      client.setQueryData(['policies'], data)
      setReason('')
      setSaved(true)
    },
  })
  const admin = session.can('mk:settings:admin')
  const errors = save.error instanceof ApiError ? Object.entries(save.error.fieldErrors()).filter(([k]) => k.startsWith('values.template_image_hosts')).map(([, v]) => v) : []
  if (q.isPending) return <Loading />
  return (
    <section aria-labelledby="image-hosts-title" className="panel">
      <h2 id="image-hosts-title">{t('web.settings.image_hosts_title')}</h2>
      <p className="hint">{t('web.settings.image_hosts_hint')}</p>
      {admin ? (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            setSaved(false)
            save.mutate()
          }}
        >
          <Field label={t('web.settings.image_hosts')} name="image_hosts" value={text} onChange={setText} multiline description={t('web.settings.image_hosts_field_hint')} {...(errors.length ? { error: errors.join(' ') } : {})} />
          <Field label={t('web.settings.image_hosts_reason')} name="image_hosts_reason" value={reason} onChange={setReason} isRequired />
          <div className="actions">
            <Btn type="submit" isDisabled={save.isPending}>
              {t('web.settings.image_hosts_save')}
            </Btn>
          </div>
          <p role="status" className="status">
            {saved ? t('web.settings.saved') : ''}
          </p>
        </form>
      ) : current.length ? (
        <ul className="plain-list">
          {current.map((h) => (
            <li key={h}>
              <code>{h}</code>
            </li>
          ))}
        </ul>
      ) : (
        <Empty text={t('web.settings.image_hosts_empty')} />
      )}
    </section>
  )
}
