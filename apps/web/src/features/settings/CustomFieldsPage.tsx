import { useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Cell, Checkbox, Column, Dialog, FieldError, Form, Heading, Input, Label, ListBox, ListBoxItem, Modal, ModalOverlay, Popover, Row, Select, SelectValue, Tab, TabList, TabPanel, Table, TableBody, TableHeader, Tabs, Text, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { CustomField, CustomFieldEntity, CustomFieldType, IntegrationClient, Locale } from '../../api/types'
import { useSession } from '../../app/Session'
import { localized, useI18n, useT } from '../../i18n/I18n'
import { usePolicies } from '../../api/hooks'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { EmptyState } from '../../components/EmptyState'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { Changed } from './ChangedCell'
import { CustomFieldInput } from '../customFields/CustomFieldInputs'
import { fieldName, readField } from '../customFields/model'
import { ENTITIES, PICKLISTS, allowedTypes, draftErrors, draftOf, newDraft, toCreate, toUpdate, type Draft, type OptionDraft } from './customFieldRules'
import ui from '../../components/ui.module.css'
import record from '../../components/record.module.css'
import styles from './Settings.module.css'
import { SubmitButton } from '../../components/SubmitButton'

const DEFAULT_KEY = '__default'
const NO_OWNER = '__users'

// Vlastní pole firem, kontaktů, leadů a obchodů (ADR-197, ADR-199). Klíč a typ se po založení nemění (jen text na dlouhý text),
// pole se nemaže, jen archivuje. Archivace nepůsobí zpětně, uložené hodnoty zůstávají a pole jde obnovit.
export function CustomFieldsPage() {
  const t = useT()
  return (
    <section aria-labelledby="custom-fields-title">
      <h2 id="custom-fields-title">{t('settings.custom_fields')}</h2>
      <p className={ui.hint}>{t('custom_fields.intro')}</p>
      <Tabs className={record.tabs}>
        <TabList aria-label={t('settings.custom_fields')} className={record.tabList}>
          {ENTITIES.map((e) => (
            <Tab key={e} id={e} className={record.tab}>
              {t('custom_fields.entity', { entity: e })}
            </Tab>
          ))}
        </TabList>
        {ENTITIES.map((e) => (
          <TabPanel key={e} id={e} className={record.panel}>
            <FieldList entity={e} />
          </TabPanel>
        ))}
      </Tabs>
    </section>
  )
}

const useFields = (entity: CustomFieldEntity) => {
  const api = useApi()
  return useQuery({ queryKey: ['custom-fields', 'admin', entity], queryFn: () => api.get<{ items: CustomField[] }>('/v1/settings/custom-fields', { entity, include_archived: true }) })
}

// Integrační klienti pro výběr vlastníka pole spravovaného integrací (ADR-235). Seznam vidí jen správce integrací,
// ostatní uvidí u pole jen identifikátor klienta a vlastníka měnit nemohou, API by změnu bez existujícího klienta odmítlo.
const useIntegrationClients = () => {
  const api = useApi()
  const { can } = useSession()
  const enabled = can('crm:integrations:manage')
  const q = useQuery({ queryKey: ['integration-clients'], queryFn: () => api.get<{ items: IntegrationClient[] }>('/v1/settings/integration-clients'), enabled })
  return { enabled, items: q.data?.items ?? [] }
}

function FieldList({ entity }: { entity: CustomFieldEntity }) {
  const i18n = useI18n()
  const { t, locale } = i18n
  const fields = useFields(entity)
  const clients = useIntegrationClients()
  const clientName = (id: string) => clients.items.find((c) => c.id === id)?.name ?? id
  const [edited, setEdited] = useState<CustomField | 'new' | null>(null)
  const [archiving, setArchiving] = useState<CustomField | null>(null)
  const items = fields.data?.items ?? []
  return (
    <>
      <div className={ui.toolbar}>
        <span />
        <Button className={ui.button} onPress={() => setEdited('new')}>
          {t('custom_fields.create')}
        </Button>
      </div>
      {fields.isPending ? (
        <Skeleton label={t('common.loading')} />
      ) : fields.error ? (
        <ProblemAlert error={fields.error} />
      ) : !items.length ? (
        <EmptyState text={t('custom_fields.empty')} />
      ) : (
        <div className={ui.tableContainer}>
          <Table aria-label={t('custom_fields.entity', { entity })} className={ui.table}>
            <TableHeader>
              <Column isRowHeader>{t('custom_fields.field_label')}</Column>
              <Column>{t('custom_fields.field_key')}</Column>
              <Column>{t('custom_fields.field_type')}</Column>
              <Column>{t('custom_fields.properties')}</Column>
              <Column>{t('common.status')}</Column>
              <Column>{t('mail.changed')}</Column>
              <Column>{t('attachments.field_actions')}</Column>
            </TableHeader>
            <TableBody items={items} dependencies={[locale]}>
              {(f) => (
                <Row id={f.id}>
                  <Cell>{localized(f.label, f.label_translations, locale)}</Cell>
                  <Cell>
                    <code>{f.key}</code>
                  </Cell>
                  <Cell>{t('custom_fields.type', { type: f.type })}</Cell>
                  <Cell>{i18n.list([f.required ? t('custom_fields.required') : null, f.personal ? t('custom_fields.personal') : null, f.owner_client_id ? t('custom_fields.managed', { name: clientName(f.owner_client_id) }) : null].filter((x): x is string => !!x)) || '—'}</Cell>
                  <Cell>{f.status === 'active' ? t('custom_fields.active') : t('custom_fields.archived')}</Cell>
                  <Cell>
                    <Changed by={f.changed_by ?? null} at={f.changed_at ?? null} />
                  </Cell>
                  <Cell>
                    <div className={styles.rowActions}>
                      <Button className={ui.button} onPress={() => setEdited(f)} aria-label={t('custom_fields.edit_named', { name: f.label })}>
                        {t('common.edit')}
                      </Button>
                      <Button className={ui.button} onPress={() => setArchiving(f)} aria-label={t(f.status === 'active' ? 'custom_fields.archive_named' : 'custom_fields.restore_named', { name: f.label })}>
                        {f.status === 'active' ? t('custom_fields.archive') : t('custom_fields.restore')}
                      </Button>
                    </div>
                  </Cell>
                </Row>
              )}
            </TableBody>
          </Table>
        </div>
      )}
      {edited ? <FieldDialog entity={entity} field={edited === 'new' ? null : edited} onClose={() => setEdited(null)} /> : null}
      {archiving ? <ArchiveDialog field={archiving} onClose={() => setArchiving(null)} /> : null}
    </>
  )
}

function useInvalidate() {
  const queryClient = useQueryClient()
  // Seznam pro správu, schémata formulářů i katalog reportů, protože ten vlastní pole nese (ADR-199).
  return async () => {
    await queryClient.invalidateQueries({ queryKey: ['custom-fields'] })
    await queryClient.invalidateQueries({ queryKey: ['reports', 'catalog'] })
  }
}

function ArchiveDialog({ field, onClose }: { field: CustomField; onClose(): void }) {
  const t = useT()
  const api = useApi()
  const invalidate = useInvalidate()
  const archive = field.status === 'active'
  const change = useMutation({
    mutationFn: () => api.patch<CustomField>(`/v1/settings/custom-fields/${field.id}`, { status: archive ? 'archived' : 'active' }, { ifMatch: field.version }),
    onSuccess: async () => {
      await invalidate()
      onClose()
    },
  })
  return (
    <ConfirmDialog
      isOpen
      onOpenChange={(o) => !o && onClose()}
      title={archive ? t('custom_fields.archive_title', { name: field.label }) : t('custom_fields.restore_title', { name: field.label })}
      text={archive ? t('custom_fields.archive_text') : t('custom_fields.restore_text')}
      action={archive ? t('custom_fields.archive') : t('custom_fields.restore')}
      pending={change.isPending}
      error={change.error}
      onConfirm={() => change.mutate()}
      onReload={() => void invalidate().then(onClose)}
    />
  )
}

// Pole z rozepsaného editoru pro vstup výchozí hodnoty stejnou komponentou jako ve formuláři záznamu.
const draftField = (d: Draft): CustomField => ({
  id: DEFAULT_KEY,
  entity: d.entity,
  key: DEFAULT_KEY,
  type: d.type,
  label: d.label,
  label_translations: {},
  help_text: null,
  help_text_translations: {},
  required: false,
  default_value: null,
  personal: d.personal,
  status: 'active',
  position: 0,
  options: d.options.map((o) => ({ code: o.code, label: o.label, label_translations: o.label_translations, active: o.active })),
  max_length: d.max_length ? Number(d.max_length) : null,
  scale: d.type === 'number' ? Number(d.scale || 0) : null,
  ref_entity: null,
  owner_client_id: null,
  version: 1,
  created_at: '',
})

function FieldDialog({ entity, field, onClose }: { entity: CustomFieldEntity; field: CustomField | null; onClose(): void }) {
  const i18n = useI18n()
  const { t } = i18n
  const api = useApi()
  const invalidate = useInvalidate()
  const policies = usePolicies()
  const locales = useQuery({ queryKey: ['locales', 'enabled'], queryFn: () => api.get<{ items: Locale[] }>('/v1/settings/locales') })
  const defaultLocale = String(policies.data?.values.default_locale ?? 'cs-CZ')
  const others = (locales.data?.items ?? []).filter((l) => l.code !== defaultLocale)
  const [draft, setDraft] = useState<Draft>(field ? draftOf(field) : newDraft(entity))
  const [clientErrors, setClientErrors] = useState<Record<string, string>>({})
  const idempotencyKey = useRef(crypto.randomUUID())
  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }))
  const save = useMutation({
    mutationFn: (d: Draft) => {
      if (!field) return api.post<CustomField>('/v1/settings/custom-fields', toCreate(d), { idempotencyKey: idempotencyKey.current })
      const changes = toUpdate(d, field)
      return Object.keys(changes).length ? api.patch<CustomField>(`/v1/settings/custom-fields/${field.id}`, changes, { ifMatch: field.version }) : Promise.resolve(field)
    },
    onSuccess: async () => {
      idempotencyKey.current = crypto.randomUUID()
      await invalidate()
      onClose()
    },
  })
  const serverErrors = save.error instanceof ApiError && save.error.status === 422 ? save.error.fieldErrors() : {}
  const errors = { ...serverErrors, ...clientErrors }
  const limits = { text_max_length: Number(policies.data?.values.custom_text_max_length ?? 255), long_text_max_length: Number(policies.data?.values.custom_long_text_max_length ?? 10000) }
  const types = allowedTypes(field)
  const clients = useIntegrationClients()
  const setOption = (i: number, patch: Partial<OptionDraft>) => set({ options: draft.options.map((o, j) => (j === i ? { ...o, ...patch } : o)) })
  return (
    <ModalOverlay className={ui.overlay} isOpen onOpenChange={(o) => !o && onClose()} isDismissable>
      <Modal className={`${ui.modal} ${styles.wideModal}`}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{field ? t('custom_fields.edit_title', { name: field.label }) : t('custom_fields.create_title', { entity })}</Heading>
          <Form
            validationErrors={errors}
            onSubmit={(e) => {
              e.preventDefault()
              const data = new FormData(e.currentTarget)
              const read = readField(draftField(draft), data, i18n)
              const next = { ...draft, default_value: 'error' in read ? draft.default_value : read.value }
              const found = draftErrors(next, field).map((x) => [x.field, t(x.key, x.params)] as const)
              if ('error' in read) found.push([fieldName(DEFAULT_KEY), t(read.error.key, read.error.params)])
              setClientErrors(Object.fromEntries(found))
              if (found.length) return
              setDraft(next)
              save.mutate(next)
            }}
          >
            {save.error && !Object.keys(serverErrors).length ? <ProblemAlert error={save.error} /> : null}
            {field ? (
              <p className={ui.hint}>{t('custom_fields.key_value', { key: field.key })}</p>
            ) : (
              <TextField name="key" value={draft.key} onChange={(v) => set({ key: v })} isRequired className={ui.field} autoFocus>
                <Label>{t('custom_fields.field_key')}</Label>
                <Input />
                <Text slot="description" className={ui.hint}>
                  {t('custom_fields.key_hint')}
                </Text>
                <FieldError className={ui.fieldError} />
              </TextField>
            )}
            <Select selectedKey={draft.type} onSelectionChange={(k) => set({ type: String(k) as CustomFieldType, default_value: null })} isDisabled={types.length < 2} className={ui.field}>
              <Label>{t('custom_fields.field_type')}</Label>
              <Button>
                <SelectValue />
              </Button>
              {field ? <Text slot="description" className={ui.hint}>{t('custom_fields.type_hint')}</Text> : null}
              <Popover className={ui.popover}>
                <ListBox className={ui.listBox} items={types.map((id) => ({ id }))}>
                  {(o) => (
                    <ListBoxItem id={o.id} className={ui.option}>
                      {t('custom_fields.type', { type: o.id })}
                    </ListBoxItem>
                  )}
                </ListBox>
              </Popover>
            </Select>
            <TextField name="label" value={draft.label} onChange={(v) => set({ label: v })} isRequired maxLength={200} className={ui.field}>
              <Label>{t('custom_fields.field_label')}</Label>
              <Input />
              <FieldError className={ui.fieldError} />
            </TextField>
            {others.map((l) => (
              <TextField key={l.code} name={`label_translations.${l.code}`} value={draft.label_translations[l.code] ?? ''} onChange={(v) => set({ label_translations: { ...draft.label_translations, [l.code]: v } })} maxLength={200} className={ui.field}>
                <Label>{t('custom_fields.label_in', { language: l.name })}</Label>
                <Input />
                <FieldError className={ui.fieldError} />
              </TextField>
            ))}
            {clients.enabled ? (
              <Select
                selectedKey={draft.owner_client_id ?? NO_OWNER}
                onSelectionChange={(k) => set({ owner_client_id: k === NO_OWNER ? null : String(k), ...(k !== NO_OWNER ? { required: false, default_value: null } : {}) })}
                isInvalid={!!errors.owner_client_id}
                className={ui.field}
              >
                <Label>{t('custom_fields.field_owner_client')}</Label>
                <Button>
                  <SelectValue />
                </Button>
                <Text slot="description" className={ui.hint}>
                  {t('custom_fields.owner_client_hint')}
                </Text>
                <FieldError className={ui.fieldError}>{errors.owner_client_id}</FieldError>
                <Popover className={ui.popover}>
                  <ListBox className={ui.listBox} items={[{ id: NO_OWNER, name: t('custom_fields.owner_client_none') }, ...clients.items.map((c) => ({ id: c.id, name: c.name }))]}>
                    {(o) => (
                      <ListBoxItem id={o.id} className={ui.option}>
                        {o.name}
                      </ListBoxItem>
                    )}
                  </ListBox>
                </Popover>
              </Select>
            ) : draft.owner_client_id ? (
              <p className={ui.hint}>{t('custom_fields.managed', { name: draft.owner_client_id })}</p>
            ) : null}
            <TextField name="help_text" value={draft.help_text} onChange={(v) => set({ help_text: v })} maxLength={200} className={ui.field}>
              <Label>{t('custom_fields.field_help')}</Label>
              <Input />
              <FieldError className={ui.fieldError} />
            </TextField>
            {draft.type === 'record' ? (
              <Select selectedKey={draft.ref_entity} onSelectionChange={(k) => set({ ref_entity: k as CustomFieldEntity })} isDisabled={!!field} isRequired isInvalid={!!errors.ref_entity} className={ui.field}>
                <Label>{t('custom_fields.field_ref_entity')}</Label>
                <Button>
                  <SelectValue />
                </Button>
                <FieldError className={ui.fieldError}>{errors.ref_entity}</FieldError>
                <Popover className={ui.popover}>
                  <ListBox className={ui.listBox} items={ENTITIES.map((id) => ({ id }))}>
                    {(o) => (
                      <ListBoxItem id={o.id} className={ui.option}>
                        {t('custom_fields.entity', { entity: o.id })}
                      </ListBoxItem>
                    )}
                  </ListBox>
                </Popover>
              </Select>
            ) : null}
            {draft.type === 'text' || draft.type === 'long_text' ? (
              <TextField name="max_length" value={draft.max_length} onChange={(v) => set({ max_length: v })} className={ui.field}>
                <Label>{t('custom_fields.field_max_length')}</Label>
                <Input inputMode="numeric" />
                <Text slot="description" className={ui.hint}>
                  {t('custom_fields.max_length_hint', { max: draft.type === 'long_text' ? limits.long_text_max_length : limits.text_max_length })}
                </Text>
                <FieldError className={ui.fieldError} />
              </TextField>
            ) : null}
            {draft.type === 'number' ? (
              <TextField name="scale" value={draft.scale} onChange={(v) => set({ scale: v })} className={ui.field}>
                <Label>{t('custom_fields.field_scale')}</Label>
                <Input inputMode="numeric" />
                <FieldError className={ui.fieldError} />
              </TextField>
            ) : null}
            {PICKLISTS.includes(draft.type) ? (
              <fieldset className={styles.optionList} aria-describedby={errors.options ? 'options-error' : undefined}>
                <legend>{t('custom_fields.options')}</legend>
                {errors.options ? (
                  <p id="options-error" className={ui.fieldError}>
                    {errors.options}
                  </p>
                ) : null}
                {draft.options.map((o, i) => (
                  <div key={i} className={styles.optionRow}>
                    <TextField name={`options.${i}.code`} value={o.code} onChange={(v) => setOption(i, { code: v })} isReadOnly={o.stored} isRequired className={ui.field}>
                      <Label>{t('custom_fields.option_code', { n: i + 1 })}</Label>
                      <Input />
                      <FieldError className={ui.fieldError} />
                    </TextField>
                    <TextField name={`options.${i}.label`} value={o.label} onChange={(v) => setOption(i, { label: v })} isRequired maxLength={200} className={ui.field}>
                      <Label>{t('custom_fields.option_label', { n: i + 1 })}</Label>
                      <Input />
                      <FieldError className={ui.fieldError} />
                    </TextField>
                    {others.map((l) => (
                      <TextField key={l.code} name={`options.${i}.label_translations.${l.code}`} value={o.label_translations[l.code] ?? ''} onChange={(v) => setOption(i, { label_translations: { ...o.label_translations, [l.code]: v } })} maxLength={200} className={ui.field}>
                        <Label>{t('custom_fields.option_label_in', { n: i + 1, language: l.name })}</Label>
                        <Input />
                        <FieldError className={ui.fieldError} />
                      </TextField>
                    ))}
                    <Checkbox isSelected={o.active} onChange={(v) => setOption(i, { active: v })} className={ui.checkbox}>
                      {t('custom_fields.option_active', { n: i + 1 })}
                    </Checkbox>
                    {!o.stored ? (
                      <Button className={ui.button} onPress={() => set({ options: draft.options.filter((_, j) => j !== i) })} aria-label={t('custom_fields.option_remove', { n: i + 1 })}>
                        {t('custom_fields.option_remove_button')}
                      </Button>
                    ) : null}
                  </div>
                ))}
                <Button className={ui.button} onPress={() => set({ options: [...draft.options, { code: '', label: '', label_translations: {}, active: true, stored: false }] })}>
                  {t('custom_fields.option_add')}
                </Button>
              </fieldset>
            ) : null}
            {draft.type !== 'user' && draft.type !== 'record' && !draft.owner_client_id ? (
              <CustomFieldInput key={`${draft.type}:${draft.options.length}`} field={draftField(draft)} limits={limits} value={draft.default_value ?? undefined} error={errors[fieldName(DEFAULT_KEY)] ?? errors.default_value} required={false} label={t('custom_fields.field_default')} />
            ) : null}
            <Checkbox isSelected={draft.required} onChange={(v) => set({ required: v })} isDisabled={!!draft.owner_client_id} className={ui.checkbox}>
              {t('custom_fields.required_label')}
            </Checkbox>
            <Checkbox isSelected={draft.personal} onChange={(v) => set({ personal: v })} isDisabled={field?.personal === true} className={ui.checkbox}>
              {t('custom_fields.personal_label')}
            </Checkbox>
            <p className={ui.hint}>{t('custom_fields.personal_hint')}</p>
            <div className={ui.actions}>
              <Button className={ui.button} slot="close">
                {t('common.cancel')}
              </Button>
              <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={save.isPending}>
                {t('common.save')}
              </SubmitButton>
            </div>
          </Form>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}
