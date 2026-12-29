import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Label, Radio, RadioGroup } from 'react-aria-components'
import { useApi, useSession } from '../../api/ApiContext'
import { ApiError, type Schemas } from '../../api/client'
import { Btn, Empty, Field, FormDialog, Loading, PageHeader, ProblemAlert } from '../../components/ui'
import { useI18n } from '../../i18n/I18n'

type Purpose = Schemas['Purpose']

// Účely souhlasu s verzovanými texty (ADR-227 bod 1). Změna textu vytvoří novou verzi, souhlasy se starou verzí platí dál.
// Texty se upravují ve výchozím jazyce tenanta, další jazyky přidá překlad za běhu v dalším kroku.
export function PurposesPage() {
  const api = useApi()
  const session = useSession()
  const { t } = useI18n()
  const locale = session.user.tenant.default_locale
  const client = useQueryClient()
  const q = useQuery({ queryKey: ['purposes'], queryFn: () => api.get<{ items: Purpose[] }>('/v1/consent-purposes') })
  const [editing, setEditing] = useState<Purpose | 'new' | null>(null)
  const canWrite = session.can('mk:purposes:write')
  return (
    <>
      <PageHeader title={t('web.purposes.title')} actions={canWrite ? <Btn onPress={() => setEditing('new')}>{t('web.purposes.new')}</Btn> : null} />
      <p className="lead">{t('web.purposes.intro')}</p>
      <ProblemAlert error={q.error} />
      {q.isPending ? (
        <Loading />
      ) : !q.data?.items.length ? (
        <Empty text={t('web.purposes.empty')} />
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">{t('web.purposes.label')}</th>
                <th scope="col">{t('web.purposes.key')}</th>
                <th scope="col">{t('web.purposes.type')}</th>
                <th scope="col">{t('web.purposes.legal_basis')}</th>
                <th scope="col">{t('web.purposes.version')}</th>
                <th scope="col">{t('web.purposes.status')}</th>
                <th scope="col">
                  <span className="sr-only">{t('web.common.actions')}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {q.data.items.map((p) => (
                <tr key={p.id}>
                  <td>{(p.texts[locale] ?? Object.values(p.texts)[0])?.label}</td>
                  <td>
                    <code>{p.key}</code>
                  </td>
                  <td>{t(`web.purpose_type.${p.type}`)}</td>
                  <td>{t(`web.legal_basis.${p.legal_basis}`)}</td>
                  <td>{p.current_version}</td>
                  <td>{t(`web.record_status.${p.status}`)}</td>
                  <td>
                    {canWrite ? (
                      <Btn variant="secondary" onPress={() => setEditing(p)} aria-label={t('web.purposes.edit_for', { key: p.key })}>
                        {t('web.common.edit')}
                      </Btn>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {editing ? <PurposeDialog purpose={editing === 'new' ? null : editing} locale={locale} onClose={() => setEditing(null)} onSaved={() => void client.invalidateQueries({ queryKey: ['purposes'] })} /> : null}
    </>
  )
}

function PurposeDialog({ purpose, locale, onClose, onSaved }: { purpose: Purpose | null; locale: string; onClose(): void; onSaved(): void }) {
  const api = useApi()
  const { t } = useI18n()
  const text = purpose ? (purpose.texts[locale] ?? { label: '', description: '' }) : { label: '', description: '' }
  const [key, setKey] = useState(purpose?.key ?? '')
  const [type, setType] = useState<string>(purpose?.type ?? 'marketing')
  const [basis, setBasis] = useState<string>(purpose?.legal_basis ?? 'consent')
  const [label, setLabel] = useState(text.label)
  const [description, setDescription] = useState(text.description)
  const [status, setStatus] = useState<string>(purpose?.status ?? 'active')
  const save = useMutation({
    mutationFn: () => {
      const texts = { ...(purpose?.texts ?? {}), [locale]: { label, description } }
      return purpose ? api.patch<Purpose>(`/v1/consent-purposes/${purpose.id}`, { texts, status }, { ifMatch: purpose.version }) : api.post<Purpose>('/v1/consent-purposes', { key, type, legal_basis: basis, texts })
    },
    onSuccess: () => {
      onSaved()
      onClose()
    },
  })
  const errors = save.error instanceof ApiError ? save.error.fieldErrors() : {}
  return (
    <FormDialog title={purpose ? t('web.purposes.edit') : t('web.purposes.new')} isOpen onOpenChange={(o) => !o && onClose()}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          save.mutate()
        }}
      >
        {purpose ? null : (
          <>
            <Field label={t('web.purposes.key')} name="key" value={key} onChange={setKey} isRequired description={t('web.purposes.key_hint')} {...(errors.key ? { error: errors.key } : {})} />
            <RadioGroup className="radio-group" value={type} onChange={setType}>
              <Label>{t('web.purposes.type')}</Label>
              <Radio value="marketing">{t('web.purpose_type.marketing')}</Radio>
              <Radio value="tracking">{t('web.purpose_type.tracking')}</Radio>
            </RadioGroup>
            <RadioGroup className="radio-group" value={basis} onChange={setBasis}>
              <Label>{t('web.purposes.legal_basis')}</Label>
              <Radio value="consent">{t('web.legal_basis.consent')}</Radio>
              <Radio value="customer_exemption" isDisabled={type === 'tracking'}>
                {t('web.legal_basis.customer_exemption')}
              </Radio>
              <p className="hint">{t('web.purposes.exemption_hint')}</p>
            </RadioGroup>
          </>
        )}
        <Field label={t('web.purposes.label')} name="label" value={label} onChange={setLabel} isRequired />
        <Field label={t('web.purposes.description')} name="description" value={description} onChange={setDescription} isRequired multiline />
        {purpose ? (
          <>
            <p className="hint">{t('web.purposes.version_hint')}</p>
            <RadioGroup className="radio-group" value={status} onChange={setStatus}>
              <Label>{t('web.purposes.status')}</Label>
              <Radio value="active">{t('web.record_status.active')}</Radio>
              <Radio value="archived">{t('web.record_status.archived')}</Radio>
            </RadioGroup>
          </>
        ) : null}
        <ProblemAlert error={save.error} />
        <div className="actions">
          <Btn type="submit" isDisabled={save.isPending}>
            {t('web.common.save')}
          </Btn>
          <Btn variant="secondary" onPress={onClose}>
            {t('web.common.cancel')}
          </Btn>
        </div>
      </form>
    </FormDialog>
  )
}
