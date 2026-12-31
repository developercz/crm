import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Checkbox, CheckboxGroup, Label, Radio, RadioGroup } from 'react-aria-components'
import { useApi, useSession } from '../../api/ApiContext'
import { ApiError, type Schemas } from '../../api/client'
import { Btn, Empty, Field, FormDialog, Loading, PageHeader, ProblemAlert } from '../../components/ui'
import { useI18n, type I18n } from '../../i18n/I18n'
import { defaultAttributeKey, fieldLabel, previewSummary, type Entity } from './mappingModel'

type Catalog = Schemas['CrmFieldCatalog']
type Mapping = Schemas['CrmFieldMapping']
type Recalc = Schemas['AttributeRecalculation']
const ENTITIES: Entity[] = ['contact', 'lead']

// Mapování polí CRM na atributy odběratele (ADR-265 až ADR-268). Směr jen z CRM do Marketingu, změna nepůsobí zpětně
// a stávající odběratele přepočítá jen přepočet. Osobní údaj jde mapovat jen s výslovným potvrzením účelu.
export function CrmMappingsPage() {
  const api = useApi()
  const session = useSession()
  const i18n = useI18n()
  const { t } = i18n
  const client = useQueryClient()
  const canWrite = session.can('mk:mappings:write')
  const mappings = useQuery({ queryKey: ['crm-mappings'], queryFn: () => api.get<{ items: Mapping[] }>('/v1/crm-field-mappings') })
  const catalogs = useCatalogs()
  const [creating, setCreating] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const change = useMutation({
    mutationFn: (m: Mapping) => api.patch<Mapping>(`/v1/crm-field-mappings/${m.id}`, { status: m.status === 'active' ? 'archived' : 'active' }, { ifMatch: m.version }),
    onSuccess: (m) => {
      setNotice(t(m.status === 'active' ? 'web.crm_mappings.restored' : 'web.crm_mappings.archived'))
      void client.invalidateQueries({ queryKey: ['crm-mappings'] })
    },
  })
  return (
    <>
      <PageHeader title={t('web.crm_mappings.title')} actions={canWrite ? <Btn onPress={() => setCreating(true)}>{t('web.crm_mappings.new')}</Btn> : null} />
      <p className="lead">{t('web.crm_mappings.intro')}</p>
      <CatalogStatus catalogs={catalogs} canWrite={canWrite} />
      <p role="status" className="status">
        {notice}
      </p>
      <ProblemAlert error={mappings.error ?? change.error} />
      <h2>{t('web.crm_mappings.list_title')}</h2>
      {mappings.isPending ? (
        <Loading />
      ) : !mappings.data?.items.length ? (
        <Empty text={t('web.crm_mappings.empty')} />
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">{t('web.crm_mappings.field')}</th>
                <th scope="col">{t('web.crm_mappings.attribute')}</th>
                <th scope="col">{t('web.crm_mappings.purposes')}</th>
                <th scope="col">{t('web.crm_mappings.warnings')}</th>
                <th scope="col">{t('web.crm_mappings.status')}</th>
                <th scope="col">
                  <span className="sr-only">{t('web.common.actions')}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {mappings.data.items.map((m) => {
                const field = catalogs.find((c) => c.entity === m.crm_entity)?.data?.fields.find((f) => f.key === m.crm_field)
                return (
                  <tr key={m.id}>
                    <td>
                      {t(`web.crm_entity.${m.crm_entity}`)}: {fieldLabel(i18n, m.crm_entity, m.crm_field, field)}
                      {m.personal ? <span className="badge badge-personal">{t('web.crm_mappings.personal')}</span> : null}
                    </td>
                    <td>
                      {m.label} <code>{m.attribute_key}</code> ({t(`web.attribute_type.${m.attribute_type}`)}
                      {m.currency ? ` ${m.currency}` : ''})
                    </td>
                    <td>{i18n.list(m.purposes.map((p) => t(`web.mapping_purpose.${p}`)))}</td>
                    <td>{m.warnings.records ? i18n.list(Object.entries(m.warnings.by_code).map(([code, n]) => t('web.crm_mappings.warning_line', { code: t(`web.mapping_warning.${code}`), count: n }))) : t('web.common.none')}</td>
                    <td>{t(`web.mapping_status.${m.status}`)}</td>
                    <td>
                      {canWrite ? (
                        <Btn variant="secondary" onPress={() => change.mutate(m)} aria-label={t(m.status === 'active' ? 'web.crm_mappings.archive_for' : 'web.crm_mappings.restore_for', { attribute: m.attribute_key })}>
                          {t(m.status === 'active' ? 'web.crm_mappings.archive' : 'web.crm_mappings.restore')}
                        </Btn>
                      ) : null}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      <Recalculations canWrite={canWrite} />
      <MappingDialog isOpen={creating} onClose={() => setCreating(false)} catalogs={catalogs} onSaved={() => setNotice(t('web.crm_mappings.saved'))} />
    </>
  )
}

type CatalogQuery = { entity: Entity; data: Catalog | undefined; error: unknown; isPending: boolean }

// Katalogy obou entit. Dokud čeká načtení z CRM, dotaz se opakuje.
function useCatalogs(): CatalogQuery[] {
  const api = useApi()
  const contact = useQuery({ queryKey: ['crm-fields', 'contact'], queryFn: () => api.get<Catalog>('/v1/crm-fields/contact'), refetchInterval: (q) => (q.state.data?.refresh_pending ? 1500 : false) })
  const lead = useQuery({ queryKey: ['crm-fields', 'lead'], queryFn: () => api.get<Catalog>('/v1/crm-fields/lead'), refetchInterval: (q) => (q.state.data?.refresh_pending ? 1500 : false) })
  return [
    { entity: 'contact', data: contact.data, error: contact.error, isPending: contact.isPending },
    { entity: 'lead', data: lead.data, error: lead.error, isPending: lead.isPending },
  ]
}

function CatalogStatus({ catalogs, canWrite }: { catalogs: CatalogQuery[]; canWrite: boolean }) {
  const api = useApi()
  const i18n = useI18n()
  const { t } = i18n
  const client = useQueryClient()
  const refresh = useMutation({
    mutationFn: (entity: Entity) => api.post<Catalog>(`/v1/crm-fields/${entity}/refresh`, {}),
    onSuccess: (data) => client.setQueryData(['crm-fields', data.entity], data),
  })
  return (
    <section aria-labelledby="catalog-title" className="panel">
      <h2 id="catalog-title">{t('web.crm_mappings.catalog_title')}</h2>
      <ul className="plain-list">
        {catalogs.map((c) => (
          <li key={c.entity}>
            <span>
              {t(`web.crm_entity.${c.entity}`)}:{' '}
              {c.isPending
                ? t('web.common.loading')
                : c.data?.refresh_pending
                  ? t('web.crm_mappings.catalog_pending')
                  : c.data?.fetched_at
                    ? t('web.crm_mappings.catalog_fetched', { at: i18n.dateTime(c.data.fetched_at), count: c.data.fields.length })
                    : t('web.crm_mappings.catalog_missing')}
              {c.data?.error_code ? ` ${t('web.crm_mappings.catalog_error', { code: c.data.error_code })}` : ''}
            </span>
            {canWrite ? (
              <Btn variant="secondary" isDisabled={!!c.data?.refresh_pending || refresh.isPending} onPress={() => refresh.mutate(c.entity)} aria-label={t('web.crm_mappings.catalog_refresh_for', { entity: t(`web.crm_entity.${c.entity}`) })}>
                {t('web.crm_mappings.catalog_refresh')}
              </Btn>
            ) : null}
          </li>
        ))}
      </ul>
      <ProblemAlert error={catalogs.find((c) => c.error)?.error ?? refresh.error} />
    </section>
  )
}

function MappingDialog({ isOpen, onClose, catalogs, onSaved }: { isOpen: boolean; onClose(): void; catalogs: CatalogQuery[]; onSaved(): void }) {
  const api = useApi()
  const i18n = useI18n()
  const { t } = i18n
  const client = useQueryClient()
  const [entity, setEntity] = useState<Entity>('contact')
  const [fieldKey, setFieldKey] = useState('')
  const [attributeKey, setAttributeKey] = useState('')
  const [label, setLabel] = useState('')
  const [type, setType] = useState('')
  const [currency, setCurrency] = useState('')
  const [purposes, setPurposes] = useState<string[]>([])
  const [ack, setAck] = useState(false)
  const [previewId, setPreviewId] = useState<string | null>(null)
  const catalog = catalogs.find((c) => c.entity === entity)?.data
  const field = catalog?.fields.find((f) => f.key === fieldKey)
  useEffect(() => {
    if (!isOpen) return
    setFieldKey('')
    setPreviewId(null)
  }, [entity, isOpen])
  useEffect(() => {
    if (!field) return
    setAttributeKey(defaultAttributeKey(field.key))
    setLabel(fieldLabel(i18n, entity, field.key, field))
    setType(field.target_types[0] ?? '')
    setCurrency('')
    setAck(false)
    setPreviewId(null)
  }, [field, entity, i18n])
  const body = useMemo(() => ({ crm_entity: entity, crm_field: fieldKey, attribute_type: type, ...(field?.crm_type === 'money' ? { currency } : {}) }), [entity, fieldKey, type, currency, field])
  const startPreview = useMutation({ mutationFn: () => api.post<Schemas['MappingPreview']>('/v1/crm-mapping-previews', body), onSuccess: (p) => setPreviewId(p.id) })
  const preview = useQuery({
    queryKey: ['crm-preview', previewId],
    queryFn: () => api.get<Schemas['MappingPreview']>(`/v1/crm-mapping-previews/${previewId}`),
    enabled: !!previewId,
    refetchInterval: (q) => (q.state.data?.state === 'pending' ? 1000 : false),
  })
  const save = useMutation({
    mutationFn: () => api.post<Mapping>('/v1/crm-field-mappings', { ...body, attribute_key: attributeKey, label, purposes, ...(field?.personal ? { personal_data_acknowledged: ack } : {}) }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['crm-mappings'] })
      onSaved()
      onClose()
    },
  })
  const errors = save.error instanceof ApiError ? save.error.fieldErrors() : startPreview.error instanceof ApiError ? startPreview.error.fieldErrors() : {}
  const shownErrors = new Set(Object.keys(errors))
  const other = (save.error ?? startPreview.error) && ![...shownErrors].some((k) => ['crm_field', 'attribute_key', 'label', 'attribute_type', 'currency', 'purposes', 'personal_data_acknowledged'].includes(k)) ? (save.error ?? startPreview.error) : null
  return (
    <FormDialog title={t('web.crm_mappings.new_title')} isOpen={isOpen} onOpenChange={(o) => !o && onClose()}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          save.mutate()
        }}
      >
        <RadioGroup className="radio-group" value={entity} onChange={(v) => setEntity(v as Entity)}>
          <Label>{t('web.crm_mappings.entity')}</Label>
          {ENTITIES.map((e) => (
            <Radio key={e} value={e}>
              {t(`web.crm_entity.${e}`)}
            </Radio>
          ))}
        </RadioGroup>
        <div className="select-field">
          <label htmlFor="crm-field">{t('web.crm_mappings.field')}</label>
          <select id="crm-field" value={fieldKey} onChange={(e) => setFieldKey(e.target.value)} required aria-describedby="crm-field-hint" aria-invalid={!!errors.crm_field}>
            <option value="">{t('web.crm_mappings.field_choose')}</option>
            {(catalog?.fields ?? []).map((f) => (
              <option key={f.key} value={f.key} disabled={!f.mappable}>
                {optionLabel(i18n, entity, f)}
              </option>
            ))}
          </select>
          <p className="hint" id="crm-field-hint">
            {catalog?.fetched_at ? t('web.crm_mappings.field_hint') : t('web.crm_mappings.catalog_missing')}
          </p>
          {errors.crm_field ? <p className="field-error">{errors.crm_field}</p> : null}
        </div>
        {field ? (
          <>
            <p className="hint">{t(field.personal ? 'web.crm_mappings.field_personal' : 'web.crm_mappings.field_not_personal', { type: field.crm_type })}</p>
            <Field label={t('web.crm_mappings.attribute_key')} name="attribute_key" value={attributeKey} onChange={setAttributeKey} isRequired description={t('web.crm_mappings.attribute_key_hint')} {...(errors.attribute_key ? { error: errors.attribute_key } : {})} />
            <Field label={t('web.crm_mappings.label')} name="label" value={label} onChange={setLabel} isRequired {...(errors.label ? { error: errors.label } : {})} />
            <RadioGroup className="radio-group" value={type} onChange={setType} isRequired {...(errors.attribute_type ? { isInvalid: true } : {})}>
              <Label>{t('web.crm_mappings.attribute_type')}</Label>
              {field.target_types.map((tt) => (
                <Radio key={tt} value={tt}>
                  {t(`web.attribute_type.${tt}`)}
                </Radio>
              ))}
              {errors.attribute_type ? <p className="field-error">{errors.attribute_type}</p> : null}
            </RadioGroup>
            {field.crm_type === 'money' ? <Field label={t('web.crm_mappings.currency')} name="currency" value={currency} onChange={setCurrency} isRequired description={t('web.crm_mappings.currency_hint')} {...(errors.currency ? { error: errors.currency } : {})} /> : null}
            <CheckboxGroup className="checkbox-group" value={purposes} onChange={setPurposes} isRequired {...(errors.purposes ? { 'aria-describedby': 'purposes-error' } : {})}>
              <Label>{t('web.crm_mappings.purposes')}</Label>
              <Checkbox value="segmentation">{t('web.mapping_purpose.segmentation')}</Checkbox>
              <Checkbox value="personalization">{t('web.mapping_purpose.personalization')}</Checkbox>
              {errors.purposes ? (
                <p className="field-error" id="purposes-error">
                  {errors.purposes}
                </p>
              ) : null}
            </CheckboxGroup>
            {field.personal ? (
              <div className="ack">
                <Checkbox className="checkbox" isSelected={ack} onChange={setAck} {...(errors.personal_data_acknowledged ? { 'aria-describedby': 'ack-error' } : {})}>
                  {t('web.crm_mappings.ack')}
                </Checkbox>
                <p className="hint">{t('web.crm_mappings.ack_hint')}</p>
                {errors.personal_data_acknowledged ? (
                  <p className="field-error" id="ack-error">
                    {errors.personal_data_acknowledged}
                  </p>
                ) : null}
              </div>
            ) : null}
            <div className="mapping-preview" aria-live="polite">
              {preview.data ? <PreviewResult preview={preview.data} i18n={i18n} /> : null}
            </div>
          </>
        ) : null}
        <ProblemAlert error={other ?? preview.error} />
        <div className="actions">
          <Btn type="submit" isDisabled={!field || save.isPending}>
            {t('web.common.save')}
          </Btn>
          {/* Tlačítko se během výpočtu nezakáže, aby neztratilo fokus, opakované stisknutí se jen ignoruje. */}
          <Btn variant="secondary" isDisabled={!field} onPress={() => !startPreview.isPending && preview.data?.state !== 'pending' && startPreview.mutate()}>
            {t('web.crm_mappings.preview')}
          </Btn>
          <Btn variant="secondary" onPress={onClose}>
            {t('web.common.cancel')}
          </Btn>
        </div>
      </form>
    </FormDialog>
  )
}

function optionLabel(i18n: I18n, entity: Entity, f: Schemas['CrmField']): string {
  const name = fieldLabel(i18n, entity, f.key, f)
  if (!f.mappable && f.not_mappable_reason) return i18n.t('web.crm_mappings.option_blocked', { field: name, reason: i18n.t(`web.not_mappable.${f.not_mappable_reason}`) })
  return f.personal ? i18n.t('web.crm_mappings.option_personal', { field: name }) : name
}

function PreviewResult({ preview, i18n }: { preview: Schemas['MappingPreview']; i18n: I18n }) {
  const { t } = i18n
  if (preview.state === 'pending') return <p role="status">{t('web.crm_mappings.preview_pending')}</p>
  if (preview.state === 'failed') return <p role="status">{t('web.crm_mappings.preview_failed', { code: preview.error_code ?? '' })}</p>
  const s = previewSummary(preview)
  return (
    <div role="status">
      <p>{t('web.crm_mappings.preview_result', { sampled: s.sampled, accepted: s.accepted, empty: s.empty, rejected: s.rejected })}</p>
      {s.byCode.length ? (
        <ul>
          {s.byCode.map(([code, n]) => (
            <li key={code}>{t('web.crm_mappings.warning_line', { code: t(`web.mapping_warning.${code}`), count: n })}</li>
          ))}
        </ul>
      ) : null}
      <p>{t('web.crm_mappings.preview_linked', { count: preview.linked_subscribers })}</p>
    </div>
  )
}

function Recalculations({ canWrite }: { canWrite: boolean }) {
  const api = useApi()
  const i18n = useI18n()
  const { t } = i18n
  const client = useQueryClient()
  const [confirming, setConfirming] = useState(false)
  const q = useQuery({
    queryKey: ['crm-recalculations'],
    queryFn: () => api.get<{ items: Recalc[] }>('/v1/crm-attribute-recalculations'),
    refetchInterval: (query) => (query.state.data?.items.some((r) => r.state === 'queued' || r.state === 'running') ? 2000 : false),
  })
  const start = useMutation({
    mutationFn: () => api.post<Recalc>('/v1/crm-attribute-recalculations', {}),
    onSuccess: () => {
      setConfirming(false)
      void client.invalidateQueries({ queryKey: ['crm-recalculations'] })
    },
  })
  const running = q.data?.items.some((r) => r.state === 'queued' || r.state === 'running')
  return (
    <section aria-labelledby="recalc-title" className="panel">
      <h2 id="recalc-title">{t('web.crm_mappings.recalc_title')}</h2>
      <p className="hint">{t('web.crm_mappings.recalc_hint')}</p>
      {canWrite ? (
        <Btn variant="secondary" isDisabled={!!running} onPress={() => setConfirming(true)}>
          {t('web.crm_mappings.recalc_start')}
        </Btn>
      ) : null}
      <ProblemAlert error={q.error} />
      {q.data?.items.length ? (
        <ul className="plain-list">
          {q.data.items.map((r) => (
            <li key={r.id}>
              {t('web.crm_mappings.recalc_line', { at: i18n.dateTime(r.created_at), state: t(`web.recalc_state.${r.state}`), records: r.records, subscribers: r.subscribers, accepted: r.accepted, rejected: r.rejected, removed: r.removed })}
              {r.error_code ? ` ${t('web.crm_mappings.catalog_error', { code: r.error_code })}` : ''}
            </li>
          ))}
        </ul>
      ) : q.data ? (
        <Empty text={t('web.crm_mappings.recalc_empty')} />
      ) : null}
      <FormDialog title={t('web.crm_mappings.recalc_confirm_title')} isOpen={confirming} onOpenChange={(o) => !o && setConfirming(false)}>
        <p>{t('web.crm_mappings.recalc_confirm_text')}</p>
        <ProblemAlert error={start.error} />
        <div className="actions">
          <Btn isDisabled={start.isPending} onPress={() => start.mutate()}>
            {t('web.crm_mappings.recalc_confirm')}
          </Btn>
          <Btn variant="secondary" onPress={() => setConfirming(false)}>
            {t('web.common.cancel')}
          </Btn>
        </div>
      </FormDialog>
    </section>
  )
}
