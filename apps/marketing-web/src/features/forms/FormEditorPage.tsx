import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useParams } from 'react-router'
import { Checkbox, CheckboxGroup, Label } from 'react-aria-components'
import { useApi, useSession } from '../../api/ApiContext'
import { ApiError, type Schemas } from '../../api/client'
import { Btn, CodeBlock, Field, Loading, PageHeader, ProblemAlert } from '../../components/ui'
import { useI18n } from '../../i18n/I18n'

type Form = Schemas['Form']

// Editor formuláře a kód pro vložení (ADR-231). Původy se vybírají jen z povolených původů nastavení tenanta.
export function FormEditorPage() {
  const { id } = useParams()
  const api = useApi()
  const session = useSession()
  const { t } = useI18n()
  const navigate = useNavigate()
  const client = useQueryClient()
  const locale = session.user.tenant.default_locale
  const form = useQuery({ queryKey: ['form', id], queryFn: () => api.get<Form>(`/v1/forms/${id}`), enabled: !!id })
  const purposes = useQuery({ queryKey: ['purposes'], queryFn: () => api.get<{ items: Schemas['Purpose'][] }>('/v1/consent-purposes') })
  const origins = useQuery({ queryKey: ['origins'], queryFn: () => api.get<{ items: Schemas['AllowedOrigin'][] }>('/v1/settings/allowed-origins') })
  const embed = useQuery({ queryKey: ['embed', id, form.data?.version], queryFn: () => api.get<Schemas['FormEmbed']>(`/v1/forms/${id}/embed`), enabled: !!id && !!form.data })
  const [name, setName] = useState('')
  const [purposeIds, setPurposeIds] = useState<string[]>([])
  const [fields, setFields] = useState<string[]>([])
  const [allowed, setAllowed] = useState<string[]>([])
  const [noScript, setNoScript] = useState(true)
  useEffect(() => {
    if (form.data) {
      setName(form.data.name)
      setPurposeIds(form.data.purpose_ids)
      setFields(form.data.fields)
      setAllowed(form.data.allowed_origins)
      setNoScript(form.data.allow_without_script)
    }
  }, [form.data])
  const canWrite = session.can('mk:forms:write')
  const save = useMutation({
    mutationFn: () => {
      const body = { name, purpose_ids: purposeIds, fields, allowed_origins: allowed, allow_without_script: noScript }
      return id ? api.patch<Form>(`/v1/forms/${id}`, body, { ifMatch: form.data!.version }) : api.post<Form>('/v1/forms', { ...body, locale })
    },
    onSuccess: (saved) => {
      client.setQueryData(['form', saved.id], saved)
      void client.invalidateQueries({ queryKey: ['forms'] })
      if (!id) void navigate(`/forms/${saved.id}`, { replace: true })
    },
  })
  if (id && form.isPending) return <Loading />
  if (id && form.error) return <ProblemAlert error={form.error} />
  const errors = save.error instanceof ApiError ? save.error.fieldErrors() : {}
  const active = (purposes.data?.items ?? []).filter((p) => p.status === 'active')
  return (
    <>
      <PageHeader title={id ? (form.data?.name ?? '') : t('web.forms.new')} />
      <p>
        <Link to="/forms">{t('web.forms.back')}</Link>
      </p>
      <form
        className="editor"
        onSubmit={(e) => {
          e.preventDefault()
          save.mutate()
        }}
      >
        <Field label={t('web.forms.name')} name="name" value={name} onChange={setName} isRequired {...(errors.name ? { error: errors.name } : {})} />
        <CheckboxGroup className="checkbox-group" value={purposeIds} onChange={setPurposeIds} isDisabled={!canWrite} {...(errors.purpose_ids ? { 'aria-describedby': 'purpose-error' } : {})}>
          <Label>{t('web.forms.purposes')}</Label>
          {active.map((p) => (
            <Checkbox key={p.id} value={p.id}>
              {(p.texts[locale] ?? Object.values(p.texts)[0])?.label} ({t(`web.purpose_type.${p.type}`)})
            </Checkbox>
          ))}
          {errors.purpose_ids ? (
            <p className="field-error" id="purpose-error">
              {errors.purpose_ids}
            </p>
          ) : null}
        </CheckboxGroup>
        <CheckboxGroup className="checkbox-group" value={fields} onChange={setFields} isDisabled={!canWrite}>
          <Label>{t('web.forms.fields')}</Label>
          <Checkbox value="first_name">{t('web.forms.field_first_name')}</Checkbox>
          <Checkbox value="last_name">{t('web.forms.field_last_name')}</Checkbox>
        </CheckboxGroup>
        <CheckboxGroup className="checkbox-group" value={allowed} onChange={setAllowed} isDisabled={!canWrite} {...(errors.allowed_origins ? { 'aria-describedby': 'origins-error' } : {})}>
          <Label>{t('web.forms.origins')}</Label>
          {(origins.data?.items ?? []).map((o) => (
            <Checkbox key={o.id} value={o.origin}>
              {o.origin}
            </Checkbox>
          ))}
          {origins.data && !origins.data.items.length ? <p className="hint">{t('web.forms.no_origins')}</p> : null}
          {errors.allowed_origins ? (
            <p className="field-error" id="origins-error">
              {errors.allowed_origins}
            </p>
          ) : null}
        </CheckboxGroup>
        <Checkbox className="checkbox" isSelected={noScript} onChange={setNoScript} isDisabled={!canWrite}>
          {t('web.forms.allow_without_script')}
        </Checkbox>
        <p className="hint">{t('web.forms.allow_without_script_hint')}</p>
        <ProblemAlert error={save.error} />
        {canWrite ? (
          <div className="actions">
            <Btn type="submit" isDisabled={save.isPending}>
              {t('web.common.save')}
            </Btn>
          </div>
        ) : null}
      </form>
      {embed.data ? (
        <section aria-labelledby="embed-title" className="embed">
          <h2 id="embed-title">{t('web.forms.embed_title')}</h2>
          <p className="hint">{t('web.forms.embed_hint')}</p>
          <p>
            <a href={embed.data.hosted_url} target="_blank" rel="noreferrer">
              {t('web.forms.hosted_link')}
            </a>
          </p>
          <CodeBlock label={t('web.forms.embed_html')} code={embed.data.html} />
          <CodeBlock label={t('web.forms.embed_script')} code={embed.data.script} />
        </section>
      ) : null}
    </>
  )
}
