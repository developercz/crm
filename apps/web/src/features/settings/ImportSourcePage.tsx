import { useRef, useState, type Key } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Checkbox, CheckboxGroup, FieldError, Form, Input, Label, ListBox, ListBoxItem, Popover, Select, SelectValue, Text, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import { usePipelines, useReasonCodes, useUsers } from '../../api/hooks'
import type { ImportMapping, ImportObject, ImportRun, ImportSource, ImportSourceCatalog, ImportSourcePipeline } from '../../api/types'
import { localized, useI18n, useT } from '../../i18n/I18n'
import { ProblemAlert } from '../../components/ProblemAlert'
import { ConflictAlert } from '../../components/ConflictAlert'
import { Skeleton } from '../../components/Skeleton'
import { Changed } from './ChangedCell'
import { sourceState, useImportSources } from './ImportPage'
import { activitiesDefault, CUSTOM_OBJECT_ENTITY, CUSTOM_OBJECTS, customMappingErrors, dryRunBody, IMPORT_OBJECTS, LEAD_STATUSES, LOCALE_OBJECTS, localeMappingErrors, missingReasons, sameDraft, sourceKey, targetStages, toDraft, toWrite, unmapped, type CustomMappingDraft, type CustomObject, type LeadStatus, type LocaleObject, type MappingDraft } from './importRules'
import { useCustomFieldSchema } from '../customFields/hooks'
import ui from '../../components/ui.module.css'
import styles from './Settings.module.css'
import { SubmitButton } from '../../components/SubmitButton'

const NONE = '__none'
const ICO_PATTERN = /^[A-Za-z0-9_]{1,100}$/
const PREFIX_PATTERN = /^\+[1-9][0-9]{0,3}$/

// Mapování a spuštění zkušebního běhu jednoho zdroje (ADR-143, ADR-146, ADR-147). Katalog zdroje se čte živě, mapování
// se ukládá celé s If-Match. Zkušební běh používá uložené mapování, proto ho nejde spustit s neuloženými změnami.
export function ImportSourcePage() {
  const t = useT()
  const api = useApi()
  const { source = '' } = useParams()
  const sources = useImportSources()
  const mapping = useQuery({ queryKey: ['import-mapping', source], queryFn: () => api.get<ImportMapping>(`/v1/import/sources/${source}/mapping`) })
  const src = sources.data?.items.find((s) => s.source === source)
  const name = t('import.source_name', { source })
  return (
    <section aria-labelledby="import-source-title">
      <p>
        <Link to="/settings/import">{t('import.back')}</Link>
      </p>
      <h2 id="import-source-title">{t('import.source_title', { source: name })}</h2>
      {sources.isPending || mapping.isPending ? (
        <Skeleton lines={6} label={t('common.loading')} />
      ) : sources.error || mapping.error ? (
        <ProblemAlert error={sources.error ?? mapping.error} />
      ) : !src ? (
        <p role="alert" className={ui.alert}>
          {t('import.source_unknown')}
        </p>
      ) : (
        <SourceWorkspace key={mapping.data.version} source={src} mapping={mapping.data} />
      )}
    </section>
  )
}

function SourceWorkspace({ source, mapping }: { source: ImportSource; mapping: ImportMapping }) {
  const t = useT()
  const api = useApi()
  const state = sourceState(source)
  const catalog = useQuery({
    queryKey: ['import-catalog', source.source],
    enabled: state === 'ready',
    queryFn: () => api.get<ImportSourceCatalog>(`/v1/import/sources/${source.source}/catalog`),
  })
  const saved = toDraft(mapping)
  const [draft, setDraft] = useState<MappingDraft>(saved)
  const dirty = !sameDraft(draft, saved)
  return (
    <>
      <p className={styles.changed}>
        {t('import.mapping_version', { version: mapping.version })} · <Changed by={mapping.changed_by} at={mapping.changed_at} />
      </p>
      {state !== 'ready' ? (
        <p role="note" className={styles.notice}>
          {t(state === 'disabled' ? 'import.source_disabled_note' : 'import.source_unconfigured_note')}
        </p>
      ) : catalog.isPending ? (
        <Skeleton lines={6} label={t('common.loading')} />
      ) : catalog.error ? (
        <>
          <ProblemAlert error={catalog.error} />
          <Button className={ui.button} onPress={() => void catalog.refetch()} isDisabled={catalog.isFetching}>
            {t('import.catalog_reload')}
          </Button>
        </>
      ) : (
        <MappingEditor source={source.source} mapping={mapping} catalog={catalog.data} draft={draft} setDraft={setDraft} dirty={dirty} onReloadCatalog={() => void catalog.refetch()} reloading={catalog.isFetching} />
      )}
      <DryRunSection source={source.source} ready={state === 'ready'} dirty={dirty} />
    </>
  )
}

// Výběr z možností s přístupným jménem pro buňku tabulky mapování.
function Choice({ label, value, onChange, options, invalid }: { label: string; value: string; onChange(v: string): void; options: { id: string; label: string }[]; invalid?: boolean }) {
  return (
    <Select aria-label={label} selectedKey={value} onSelectionChange={(k: Key | null) => k !== null && onChange(String(k))} isInvalid={invalid} className={styles.cellSelect}>
      <Button>
        <SelectValue />
      </Button>
      <Popover className={ui.popover}>
        <ListBox className={ui.listBox} items={options}>
          {(o) => (
            <ListBoxItem id={o.id} className={ui.option}>
              {o.label}
            </ListBoxItem>
          )}
        </ListBox>
      </Popover>
    </Select>
  )
}

function MappingEditor(props: {
  source: string
  mapping: ImportMapping
  catalog: ImportSourceCatalog
  draft: MappingDraft
  setDraft(update: (d: MappingDraft) => MappingDraft): void
  dirty: boolean
  onReloadCatalog(): void
  reloading: boolean
}) {
  const { source, mapping, catalog, draft, setDraft, dirty } = props
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const queryClient = useQueryClient()
  const crmPipelines = usePipelines()
  const pipelines = crmPipelines.pipelines
  const { users } = useUsers()
  const { codes } = useReasonCodes('lead_disqualification')
  const targets = targetStages(pipelines)
  const targetOptions = [{ id: NONE, label: t('import.unmapped_option') }, ...targets.map(({ pipeline, stage }) => ({ id: stage.id, label: `${localized(pipeline.name, pipeline.name_translations, i18n.locale)} · ${localized(stage.name, stage.name_translations, i18n.locale)}` }))]
  const userOptions = [{ id: NONE, label: t('import.unmapped_option') }, ...users.map((u) => ({ id: u.id, label: u.display_name }))]
  const statusOptions = [{ id: NONE, label: t('import.unmapped_option') }, ...LEAD_STATUSES.map((s) => ({ id: s, label: t('leads.status', { status: s }) }))]
  const reasonOptions = codes.filter((c) => c.active).map((c) => ({ id: c.code, label: c.label }))
  const missing = unmapped(catalog, draft)
  const reasonsMissing = missingReasons(draft)
  const icoInvalid = draft.ico.trim() !== '' && !ICO_PATTERN.test(draft.ico.trim())
  const schemas = { account: useCustomFieldSchema('account'), contact: useCustomFieldSchema('contact'), lead: useCustomFieldSchema('lead'), deal: useCustomFieldSchema('deal') }
  const customErrors = customMappingErrors(draft, Object.fromEntries(Object.entries(schemas).map(([e, q]) => [e, q.data?.fields ?? []])))
  const localeErrors = localeMappingErrors(draft)
  // Položky mapování, které se netýkají ničeho v aktuálním katalogu zdroje.
  const known = new Set([...catalog.deal_pipelines, ...catalog.lead_pipelines].flatMap((p) => p.stages.map((s) => sourceKey(p.id, s.id))))
  const owners = new Set(catalog.owners.map((o) => o.id))
  const stale = [...Object.keys(draft.deals), ...Object.keys(draft.leads)].filter((k) => !known.has(k)).length + Object.keys(draft.owners).filter((k) => !owners.has(k)).length

  const save = useMutation({
    mutationFn: () => api.put<ImportMapping>(`/v1/import/sources/${source}/mapping`, toWrite(draft), mapping.version > 0 ? { ifMatch: mapping.version } : {}),
    onSuccess: async (result) => {
      queryClient.setQueryData(['import-mapping', source], result)
      await queryClient.invalidateQueries({ queryKey: ['import-sources'] })
    },
  })
  const conflict = save.error instanceof ApiError && save.error.status === 412
  const reload = async () => {
    save.reset()
    await queryClient.invalidateQueries({ queryKey: ['import-mapping', source] })
  }
  const setDeal = (k: string, v: string) =>
    setDraft((d) => {
      const deals = { ...d.deals }
      if (v === NONE) delete deals[k]
      else deals[k] = v
      return { ...d, deals }
    })
  const setLead = (k: string, status: string, reason: string | null) =>
    setDraft((d) => {
      const leads = { ...d.leads }
      if (status === NONE) delete leads[k]
      else leads[k] = { status: status as LeadStatus, reason: status === 'disqualified' ? reason : null }
      return { ...d, leads }
    })
  const setOwner = (k: string, v: string) =>
    setDraft((d) => {
      const next = { ...d.owners }
      if (v === NONE) delete next[k]
      else next[k] = v
      return { ...d, owners: next }
    })
  // Stav pro záznamy bez hodnoty ve zdroji má prázdný popisek, pojmenuje ho UI (kontrakt v1.28).
  const stageLabel = (label: string) => label || t('import.stage_empty')
  const leadHint = t('import.lead_stages_hint', { source: catalog.source })
  const pipelineTitle = (p: ImportSourcePipeline) => (
    <h4>
      {p.label}
      {p.archived ? <span className={ui.badge}> {t('import.archived')}</span> : null}
    </h4>
  )

  // Cílové fáze se posuzují až nad načtenými pipeline CRM, jinak by každá mapovaná fáze vypadala neplatně.
  if (crmPipelines.isPending) return <Skeleton lines={6} label={t('common.loading')} />
  if (crmPipelines.error) return <ProblemAlert error={crmPipelines.error} />

  return (
    <Form
      aria-labelledby="import-mapping-title"
      onSubmit={(e) => {
        e.preventDefault()
        if (dirty && !reasonsMissing && !icoInvalid && !customErrors.size && !localeErrors.size) save.mutate()
      }}
    >
      <div className={ui.toolbar}>
        <h3 id="import-mapping-title">{t('import.mapping')}</h3>
        <Button className={ui.button} onPress={props.onReloadCatalog} isDisabled={props.reloading}>
          {t('import.catalog_reload')}
        </Button>
      </div>
      <p className={ui.hint}>{t('import.catalog_hint', { account: catalog.account_id })}</p>
      {missing.deals + missing.leads + missing.owners ? (
        <div role="note" className={styles.notice}>
          <p>{t('import.unmapped_summary', missing)}</p>
          <p>{t('import.unmapped_effect')}</p>
        </div>
      ) : (
        <p role="note" className={ui.hint}>
          {t('import.mapping_complete')}
        </p>
      )}
      {stale ? <p className={ui.hint}>{t('import.stale_entries', { count: stale })}</p> : null}

      <h3>{t('import.deal_stages')}</h3>
      {!catalog.deal_pipelines.length ? <p className={ui.hint}>{t('import.no_pipelines')}</p> : null}
      {catalog.deal_pipelines.map((p) => (
        <div key={p.id}>
          {pipelineTitle(p)}
          <div className={ui.tableContainer}>
            <table className={ui.table}>
              <thead>
                <tr>
                  <th scope="col">{t('import.source_stage')}</th>
                  <th scope="col">{t('import.probability')}</th>
                  <th scope="col">{t('import.target_stage')}</th>
                </tr>
              </thead>
              <tbody>
                {p.stages.map((s) => {
                  const k = sourceKey(p.id, s.id)
                  const value = draft.deals[k] ?? NONE
                  const target = targets.find((x) => x.stage.id === value)
                  return (
                    <tr key={s.id}>
                      <th scope="row">
                        {stageLabel(s.label)}
                        {s.archived ? <span className={ui.badge}> {t('import.archived')}</span> : null}
                      </th>
                      <td>{s.probability === null ? '—' : i18n.percent(s.probability)}</td>
                      <td>
                        {s.closed === true ? (
                          <span className={ui.hint}>{t('import.closed_stage')}</span>
                        ) : (
                          <>
                            <Choice label={t('import.target_stage_for', { stage: stageLabel(s.label) })} value={value} onChange={(v) => setDeal(k, v)} options={targetOptions} invalid={value !== NONE && !target} />
                            {value !== NONE && !target ? <p className={ui.fieldError}>{t('import.target_invalid')}</p> : null}
                            {target?.stage.gates?.length ? <p className={ui.hint}>{t('import.gate_note')}</p> : null}
                          </>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>
      ))}

      <h3>{t('import.lead_stages')}</h3>
      {leadHint ? <p className={ui.hint}>{leadHint}</p> : null}
      {!catalog.lead_pipelines.length ? <p className={ui.hint}>{t('import.no_pipelines')}</p> : null}
      {catalog.lead_pipelines.map((p) => (
        <div key={p.id}>
          {pipelineTitle(p)}
          <div className={ui.tableContainer}>
            <table className={ui.table}>
              <thead>
                <tr>
                  <th scope="col">{t('import.source_stage')}</th>
                  <th scope="col">{t('import.lead_status')}</th>
                  <th scope="col">{t('import.reason')}</th>
                </tr>
              </thead>
              <tbody>
                {p.stages.map((s) => {
                  const k = sourceKey(p.id, s.id)
                  const entry = draft.leads[k]
                  return (
                    <tr key={s.id}>
                      <th scope="row">
                        {stageLabel(s.label)}
                        {s.archived ? <span className={ui.badge}> {t('import.archived')}</span> : null}
                      </th>
                      <td>
                        <Choice label={t('import.lead_status_for', { stage: stageLabel(s.label) })} value={entry?.status ?? NONE} onChange={(v) => setLead(k, v, entry?.reason ?? null)} options={statusOptions} />
                      </td>
                      <td>
                        {entry?.status === 'disqualified' ? (
                          <>
                            <Choice label={t('import.reason_for', { stage: stageLabel(s.label) })} value={entry.reason ?? ''} onChange={(v) => setLead(k, 'disqualified', v)} options={reasonOptions} invalid={!entry.reason} />
                            {!entry.reason ? <p className={ui.fieldError}>{t('import.reason_missing')}</p> : null}
                          </>
                        ) : (
                          '—'
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>
      ))}

      <h3>{t('import.owners')}</h3>
      <div className={ui.tableContainer}>
        <table className={ui.table}>
          <thead>
            <tr>
              <th scope="col">{t('import.source_owner')}</th>
              <th scope="col">{t('import.crm_user')}</th>
            </tr>
          </thead>
          <tbody>
            {catalog.owners.map((o) => {
              const label = o.name ?? o.email ?? t('import.owner_unnamed', { id: o.id })
              return (
                <tr key={o.id}>
                  <th scope="row">
                    {label}
                    {o.archived ? <span className={ui.badge}> {t('import.archived_owner')}</span> : null}
                    {o.email && o.name ? <span className={`${ui.hint} ${styles.block}`}>{o.email}</span> : null}
                  </th>
                  <td>
                    <Choice label={t('import.crm_user_for', { owner: label })} value={draft.owners[o.id] ?? NONE} onChange={(v) => setOwner(o.id, v)} options={userOptions} />
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      <CustomFieldMapping catalog={catalog} draft={draft} setDraft={setDraft} errors={customErrors} />

      <LocaleMapping catalog={catalog} draft={draft} setDraft={setDraft} errors={localeErrors} />

      <TextField value={draft.ico} onChange={(v) => setDraft((d) => ({ ...d, ico: v }))} isInvalid={icoInvalid} maxLength={100} className={ui.field}>
        <Label>{t('import.ico_property')}</Label>
        <Input />
        <Text slot="description" className={ui.hint}>
          {t('import.ico_hint')}
        </Text>
        <FieldError className={ui.fieldError}>{t('import.ico_invalid')}</FieldError>
      </TextField>

      {conflict ? <ConflictAlert onReload={() => void reload()} /> : <ProblemAlert error={save.error} listErrors />}
      <div className={ui.actions}>
        {reasonsMissing ? <p className={ui.hint}>{t('import.reason_missing')}</p> : null}
        <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={!dirty || save.isPending || reasonsMissing > 0 || icoInvalid || customErrors.size > 0 || localeErrors.size > 0}>
          {t('import.save_mapping')}
        </SubmitButton>
      </div>
    </Form>
  )
}

// Jazyk komunikace kontaktů a leadů (ADR-253). Vlastnost zdroje se zadá názvem jako vlastnost s IČO, výchozí je u HubSpotu
// hs_language. Hodnotu ve tvaru kódu jazyka (en-us, pt_BR) převede import sám, jiné hodnoty (popisek English) převede mapa.
function LocaleMapping({ catalog, draft, setDraft, errors }: { catalog: ImportSourceCatalog; draft: MappingDraft; setDraft(update: (d: MappingDraft) => MappingDraft): void; errors: Map<string, string> }) {
  const t = useT()
  const set = (object: LocaleObject, update: (m: MappingDraft['locale'][LocaleObject]) => MappingDraft['locale'][LocaleObject]) => setDraft((d) => ({ ...d, locale: { ...d.locale, [object]: update(d.locale[object]) } }))
  return (
    <section aria-labelledby="import-locale-title">
      <h3 id="import-locale-title">{t('import.locale_title')}</h3>
      <p className={ui.hint}>{t('import.locale_hint', { source: catalog.source })}</p>
      {LOCALE_OBJECTS.map((object) => {
        const m = draft.locale[object]
        const at = `preferred_locale.${object}`
        const propertyError = errors.get(`${at}.source_property`)
        return (
          <fieldset key={object} className={styles.mappingItem}>
            <legend>{t('import.object_value', { object })}</legend>
            <TextField value={m.property} onChange={(v) => set(object, (x) => ({ ...x, property: v }))} isInvalid={!!propertyError} maxLength={100} className={ui.field}>
              <Label>{t('import.locale_property', { object: t('import.object_value', { object }) })}</Label>
              <Input />
              <Text slot="description" className={ui.hint}>
                {t('import.locale_property_hint')}
              </Text>
              <FieldError className={ui.fieldError}>{propertyError ? t(propertyError) : ''}</FieldError>
            </TextField>
            {m.valueMap.map((v, i) => {
              const sourceError = errors.get(`${at}.value_map[${i}].source_value`)
              const localeError = errors.get(`${at}.value_map[${i}].locale`)
              const row = (patch: Partial<{ source: string; locale: string }>) => set(object, (x) => ({ ...x, valueMap: x.valueMap.map((y, j) => (j === i ? { ...y, ...patch } : y)) }))
              return (
                <div key={i} className={styles.mappingRow}>
                  <TextField value={v.source} onChange={(source) => row({ source })} isInvalid={!!sourceError} maxLength={200} className={ui.field}>
                    <Label>{t('import.locale_source_value_n', { n: i + 1 })}</Label>
                    <Input />
                    <FieldError className={ui.fieldError}>{sourceError ? t(sourceError) : ''}</FieldError>
                  </TextField>
                  <TextField value={v.locale} onChange={(locale) => row({ locale })} isInvalid={!!localeError} maxLength={6} className={ui.field}>
                    <Label>{t('import.locale_code_n', { n: i + 1 })}</Label>
                    <Input />
                    <FieldError className={ui.fieldError}>{localeError ? t(localeError) : ''}</FieldError>
                  </TextField>
                  <Button className={ui.button} onPress={() => set(object, (x) => ({ ...x, valueMap: x.valueMap.filter((_, j) => j !== i) }))} aria-label={t('import.locale_remove_n', { n: i + 1 })}>
                    {t('conversion_mapping.remove')}
                  </Button>
                </div>
              )
            })}
            <Button className={ui.button} isDisabled={!m.property.trim()} onPress={() => set(object, (x) => ({ ...x, valueMap: [...x.valueMap, { source: '', locale: '' }] }))}>
              {t('import.locale_add_value')}
            </Button>
          </fieldset>
        )
      })}
    </section>
  )
}

// Mapování vlastností zdroje na vlastní pole firem, kontaktů, leadů a obchodů (ADR-204). Vlastnosti nabízí katalog zdroje,
// cílová pole schéma vlastních polí. U číselníku jde hodnotám zdroje přiřadit kód volby, bez přiřazení platí shodný kód.
// Hodnotu, kterou pole nepřijme, běh vynechá a ohlásí jako varování, záznam převede bez ní.
function CustomFieldMapping({ catalog, draft, setDraft, errors }: { catalog: ImportSourceCatalog; draft: MappingDraft; setDraft(update: (d: MappingDraft) => MappingDraft): void; errors: Map<string, string> }) {
  const t = useT()
  const i18n = useI18n()
  const schemas = { account: useCustomFieldSchema('account'), contact: useCustomFieldSchema('contact'), lead: useCustomFieldSchema('lead'), deal: useCustomFieldSchema('deal') }
  const update = (i: number, patch: Partial<CustomMappingDraft>) => setDraft((d) => ({ ...d, custom: d.custom.map((c, j) => (j === i ? { ...c, ...patch } : c)) }))
  const remove = (i: number) => setDraft((d) => ({ ...d, custom: d.custom.filter((_, j) => j !== i) }))
  const add = () => setDraft((d) => ({ ...d, custom: [...d.custom, { object: 'accounts', property: '', field: '', valueMap: {} }] }))
  const objectOptions = CUSTOM_OBJECTS.map((o) => ({ id: o, label: t('import.object_value', { object: o }) }))
  return (
    <section aria-labelledby="import-custom-title">
      <h3 id="import-custom-title">{t('import.custom_fields')}</h3>
      <p className={ui.hint}>{t('import.custom_fields_hint', { source: catalog.source })}</p>
      {!draft.custom.length ? <p className={ui.hint}>{t('import.custom_fields_empty')}</p> : null}
      <ul className={styles.mappingList}>
        {draft.custom.map((c, i) => {
          const entity = CUSTOM_OBJECT_ENTITY[c.object]
          const fields = (schemas[entity].data?.fields ?? []).filter((f) => f.status === 'active' || f.key === c.field)
          const props = catalog.properties[c.object] ?? []
          const property = props.find((p) => p.name === c.property)
          const target = fields.find((f) => f.key === c.field)
          const n = i + 1
          const fieldError = errors.get(`custom_fields[${i}].field_key`)
          const mapError = errors.get(`custom_fields[${i}].value_map`)
          const picklist = target && (target.type === 'picklist' || target.type === 'multi_picklist')
          return (
            <li key={i} className={styles.mappingItem}>
              <div className={styles.mappingRow}>
                <Choice label={t('import.custom_object_for', { n })} value={c.object} onChange={(v) => update(i, { object: v as CustomObject, field: '', valueMap: {} })} options={objectOptions} />
                <Choice
                  label={t('import.custom_property_for', { n })}
                  value={c.property || NONE}
                  onChange={(v) => update(i, { property: v === NONE ? '' : v, valueMap: {} })}
                  options={[{ id: NONE, label: t('import.custom_choose_property') }, ...(property || !c.property ? [] : [{ id: c.property, label: c.property }]), ...props.map((p) => ({ id: p.name, label: `${p.label} (${p.name})` }))]}
                />
                <Choice
                  label={t('import.custom_field_for', { n })}
                  value={c.field || NONE}
                  onChange={(v) => update(i, { field: v === NONE ? '' : v, valueMap: {} })}
                  options={[{ id: NONE, label: t('import.custom_choose_field') }, ...fields.map((f) => ({ id: f.key, label: localized(f.label, f.label_translations, i18n.locale) }))]}
                  invalid={!!fieldError}
                />
                <Button className={ui.button} onPress={() => remove(i)}>
                  {t('import.custom_remove', { n })}
                </Button>
              </div>
              {fieldError ? <p className={ui.fieldError}>{t(fieldError)}</p> : null}
              {c.property && !property ? <p className={ui.hint}>{t('import.custom_property_missing')}</p> : null}
              {target ? <p className={ui.hint}>{t('import.custom_type_hint', { type: t('custom_fields.type', { type: target.type }), personal: target.personal ? 'yes' : 'no' })}</p> : null}
              {picklist && property?.options.length ? (
                <div className={ui.tableContainer}>
                  <table className={ui.table}>
                    <caption className={ui.hint}>{t('import.custom_value_map', { n })}</caption>
                    <thead>
                      <tr>
                        <th scope="col">{t('import.custom_source_value')}</th>
                        <th scope="col">{t('import.custom_target_option')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {property.options.map((o) => (
                        <tr key={o.value}>
                          <th scope="row">{o.label}</th>
                          <td>
                            <Choice
                              label={t('import.custom_target_option_for', { value: o.label })}
                              value={c.valueMap[o.value] || NONE}
                              onChange={(v) => update(i, { valueMap: { ...c.valueMap, [o.value]: v === NONE ? '' : v } })}
                              options={[{ id: NONE, label: t('import.custom_same_code') }, ...target.options.filter((x) => x.active).map((x) => ({ id: x.code, label: localized(x.label, x.label_translations, i18n.locale) }))]}
                              invalid={!!mapError}
                            />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : null}
              {mapError ? <p className={ui.fieldError}>{t(mapError)}</p> : null}
            </li>
          )
        })}
      </ul>
      <Button className={ui.button} onPress={add}>
        {t('import.custom_add')}
      </Button>
    </section>
  )
}

// Zkušební běh s rozsahem podle ADR-146. Odesílá se jen to, co se liší od výchozích hodnot. Přílohy zdroj zatím nepřevádí.
function DryRunSection({ source, ready, dirty }: { source: string; ready: boolean; dirty: boolean }) {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { users } = useUsers()
  const defaultSince = activitiesDefault(i18n.today())
  const [objects, setObjects] = useState<ImportObject[]>(IMPORT_OBJECTS)
  const [since, setSince] = useState(defaultSince)
  const [owner, setOwner] = useState(NONE)
  const [prefix, setPrefix] = useState('+420')
  const key = useRef(crypto.randomUUID())
  const start = useMutation({
    mutationFn: () =>
      api.post<ImportRun>('/v1/import/runs', dryRunBody(source as ImportRun['source'], { objects, since, defaultSince, ownerId: owner === NONE ? null : owner, prefix }), { idempotencyKey: key.current }),
    onSuccess: async (run) => {
      key.current = crypto.randomUUID()
      queryClient.setQueryData(['import-run', run.id], run)
      await queryClient.invalidateQueries({ queryKey: ['import-runs'] })
      await navigate(`/settings/import/runs/${run.id}`)
    },
  })
  const prefixInvalid = !PREFIX_PATTERN.test(prefix)
  return (
    <Form
      aria-labelledby="import-dry-run-title"
      onSubmit={(e) => {
        e.preventDefault()
        if (ready && !dirty && objects.length && !prefixInvalid && since) start.mutate()
      }}
    >
      <h3 id="import-dry-run-title">{t('import.dry_run')}</h3>
      <p className={ui.hint}>{t('import.dry_run_hint')}</p>
      <CheckboxGroup value={objects} onChange={(v) => setObjects(v as ImportObject[])} isInvalid={!objects.length} className={ui.field}>
        <Label>{t('import.scope_objects')}</Label>
        {IMPORT_OBJECTS.map((o) => (
          <Checkbox key={o} value={o} className={ui.checkbox}>
            {t('import.object_value', { object: o })}
          </Checkbox>
        ))}
        <Text slot="description" className={ui.hint}>
          {t('import.scope_fixed')}
        </Text>
        <FieldError className={ui.fieldError}>{t('import.objects_required')}</FieldError>
      </CheckboxGroup>
      <TextField type="date" value={since} onChange={setSince} isRequired className={ui.field}>
        <Label>{t('import.activities_since')}</Label>
        <Input />
        <Text slot="description" className={ui.hint}>
          {t('import.activities_hint')}
        </Text>
      </TextField>
      <Checkbox isSelected={false} isDisabled className={ui.checkbox} aria-describedby="import-attachments-hint">
        {t('import.attachments')}
      </Checkbox>
      <p id="import-attachments-hint" className={ui.hint}>
        {t('import.attachments_hint')}
      </p>
      <Select selectedKey={owner} onSelectionChange={(k) => k !== null && setOwner(String(k))} className={ui.field}>
        <Label>{t('import.default_owner')}</Label>
        <Button>
          <SelectValue />
        </Button>
        <Text slot="description" className={ui.hint}>
          {t('import.default_owner_hint')}
        </Text>
        <Popover className={ui.popover}>
          <ListBox className={ui.listBox} items={[{ id: NONE, display_name: t('import.default_owner_none') }, ...users]}>
            {(u) => (
              <ListBoxItem id={u.id} className={ui.option}>
                {u.display_name}
              </ListBoxItem>
            )}
          </ListBox>
        </Popover>
      </Select>
      <TextField value={prefix} onChange={setPrefix} isInvalid={prefixInvalid} isRequired maxLength={5} className={ui.field}>
        <Label>{t('import.phone_prefix')}</Label>
        <Input inputMode="tel" />
        <Text slot="description" className={ui.hint}>
          {t('import.phone_prefix_hint')}
        </Text>
        <FieldError className={ui.fieldError}>{t('import.phone_prefix_invalid')}</FieldError>
      </TextField>
      <ProblemAlert error={start.error} listErrors />
      <div className={ui.actions}>
        {dirty ? <p className={ui.hint}>{t('import.unsaved_mapping')}</p> : null}
        <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={!ready || dirty || start.isPending || !objects.length || prefixInvalid || !since}>
          {t('import.start_dry_run')}
        </SubmitButton>
      </div>
    </Form>
  )
}
