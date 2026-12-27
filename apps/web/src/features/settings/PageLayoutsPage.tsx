import { useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Button,
  Cell,
  Checkbox,
  CheckboxGroup,
  Column,
  Dialog,
  DropIndicator,
  FieldError,
  Form,
  GridList,
  GridListItem,
  Heading,
  Input,
  Label,
  ListBox,
  ListBoxItem,
  Modal,
  ModalOverlay,
  Popover,
  Row,
  Select,
  SelectValue,
  Tab,
  TabList,
  TabPanel,
  Table,
  TableBody,
  TableHeader,
  Tabs,
  Text,
  TextField,
  useDragAndDrop,
} from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { CustomFieldEntity, Locale, PageLayout, RecordField } from '../../api/types'
import { localized, useI18n, useT } from '../../i18n/I18n'
import { usePolicies } from '../../api/hooks'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { EmptyState } from '../../components/EmptyState'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { Changed } from './ChangedCell'
import { ENTITIES } from './customFieldRules'
import { textParams } from './ValidationRulesPage'
import { useStableErrors } from '../layouts/useRuleCheck'
import { useRecordFields } from '../layouts/hooks'
import { useFieldLabels } from '../layouts/labels'
import { ROLES, draftOfLayout, layoutDraftErrors, moveField, moveSection, newLayoutDraft, newSection, placedFields, toCreate, toUpdate, type LayoutDraft, type SectionDraft } from './layoutEditorModel'
import ui from '../../components/ui.module.css'
import record from '../../components/record.module.css'
import styles from './Settings.module.css'
import { SubmitButton } from '../../components/SubmitButton'

// Rozložení detailu a formulářů záznamu podle role (ADR-202). Rozložení je jen ovládání: pole mimo rozložení API dál vrací
// a přijímá podle oprávnění, povinnost na rozložení platí jen ve formuláři. Vlastní pole, která rozložení nezná, ukáže
// formulář i detail v sekci Další údaje.
export function PageLayoutsPage() {
  const t = useT()
  return (
    <section aria-labelledby="page-layouts-title">
      <h2 id="page-layouts-title">{t('settings.page_layouts')}</h2>
      <p className={ui.hint}>{t('page_layouts.intro')}</p>
      <Tabs className={record.tabs}>
        <TabList aria-label={t('settings.page_layouts')} className={record.tabList}>
          {ENTITIES.map((e) => (
            <Tab key={e} id={e} className={record.tab}>
              {t('custom_fields.entity', { entity: e })}
            </Tab>
          ))}
        </TabList>
        {ENTITIES.map((e) => (
          <TabPanel key={e} id={e} className={record.panel}>
            <LayoutList entity={e} />
          </TabPanel>
        ))}
      </Tabs>
    </section>
  )
}

const useLayouts = (entity: CustomFieldEntity) => {
  const api = useApi()
  return useQuery({ queryKey: ['page-layouts', 'admin', entity], queryFn: () => api.get<{ items: PageLayout[] }>('/v1/settings/page-layouts', { entity }) })
}

function useInvalidate() {
  const queryClient = useQueryClient()
  return () => queryClient.invalidateQueries({ queryKey: ['page-layouts'] })
}

function LayoutList({ entity }: { entity: CustomFieldEntity }) {
  const i18n = useI18n()
  const { t } = i18n
  const layouts = useLayouts(entity)
  const [edited, setEdited] = useState<PageLayout | 'new' | null>(null)
  const [archiving, setArchiving] = useState<PageLayout | null>(null)
  const items = layouts.data?.items ?? []
  return (
    <>
      <div className={ui.toolbar}>
        <span />
        <Button className={ui.button} onPress={() => setEdited('new')}>
          {t('page_layouts.create')}
        </Button>
      </div>
      {layouts.isPending ? (
        <Skeleton label={t('common.loading')} />
      ) : layouts.error ? (
        <ProblemAlert error={layouts.error} />
      ) : !items.length ? (
        <EmptyState text={t('page_layouts.empty')} />
      ) : (
        <div className={ui.tableContainer}>
          <Table aria-label={t('page_layouts.list', { entity })} className={ui.table}>
            <TableHeader>
              <Column isRowHeader>{t('page_layouts.field_name')}</Column>
              <Column>{t('page_layouts.field_roles')}</Column>
              <Column>{t('page_layouts.field_priority')}</Column>
              <Column>{t('common.status')}</Column>
              <Column>{t('mail.changed')}</Column>
              <Column>{t('attachments.field_actions')}</Column>
            </TableHeader>
            <TableBody items={items}>
              {(l) => (
                <Row id={l.id}>
                  <Cell>{l.is_default ? t('page_layouts.name_default', { name: l.name }) : l.name}</Cell>
                  <Cell>{l.roles.length ? i18n.list(l.roles.map((r) => t('page_layouts.role', { role: r }))) : '—'}</Cell>
                  <Cell>{i18n.number(l.priority)}</Cell>
                  <Cell>{l.status === 'active' ? t('page_layouts.active') : t('page_layouts.archived')}</Cell>
                  <Cell>
                    <Changed by={l.changed_by ?? null} at={l.changed_at ?? null} />
                  </Cell>
                  <Cell>
                    <div className={styles.rowActions}>
                      <Button className={ui.button} onPress={() => setEdited(l)} aria-label={t('page_layouts.edit_named', { name: l.name })}>
                        {t('common.edit')}
                      </Button>
                      <Button className={ui.button} onPress={() => setArchiving(l)} aria-label={t(l.status === 'active' ? 'page_layouts.archive_named' : 'page_layouts.restore_named', { name: l.name })}>
                        {l.status === 'active' ? t('page_layouts.archive') : t('page_layouts.restore')}
                      </Button>
                    </div>
                  </Cell>
                </Row>
              )}
            </TableBody>
          </Table>
        </div>
      )}
      {edited ? <LayoutDialog entity={entity} layout={edited === 'new' ? null : edited} onClose={() => setEdited(null)} /> : null}
      {archiving ? <ArchiveDialog layout={archiving} onClose={() => setArchiving(null)} /> : null}
    </>
  )
}

function ArchiveDialog({ layout, onClose }: { layout: PageLayout; onClose(): void }) {
  const t = useT()
  const api = useApi()
  const invalidate = useInvalidate()
  const archive = layout.status === 'active'
  const change = useMutation({
    mutationFn: () => api.patch<PageLayout>(`/v1/settings/page-layouts/${layout.id}`, { status: archive ? 'archived' : 'active' }, { ifMatch: layout.version }),
    onSuccess: async () => {
      await invalidate()
      onClose()
    },
  })
  return (
    <ConfirmDialog
      isOpen
      onOpenChange={(o) => !o && onClose()}
      title={t(archive ? 'page_layouts.archive_title' : 'page_layouts.restore_title', { name: layout.name })}
      text={t(archive ? 'page_layouts.archive_text' : 'page_layouts.restore_text')}
      action={archive ? t('page_layouts.archive') : t('page_layouts.restore')}
      pending={change.isPending}
      error={change.error}
      onConfirm={() => change.mutate()}
      onReload={() => void invalidate().then(onClose)}
    />
  )
}

function LayoutDialog({ entity, layout, onClose }: { entity: CustomFieldEntity; layout: PageLayout | null; onClose(): void }) {
  const i18n = useI18n()
  const { t } = i18n
  const api = useApi()
  const invalidate = useInvalidate()
  const policies = usePolicies()
  const recordFields = useRecordFields(entity)
  const labels = useFieldLabels(entity)
  const locales = useQuery({ queryKey: ['locales', 'enabled'], queryFn: () => api.get<{ items: Locale[] }>('/v1/settings/locales') })
  const defaultLocale = String(policies.data?.values.default_locale ?? 'cs-CZ')
  const others = (locales.data?.items ?? []).filter((l) => l.code !== defaultLocale)
  const fields = recordFields.data?.fields ?? []
  const [draft, setDraft] = useState<LayoutDraft | null>(layout ? draftOfLayout(layout) : null)
  const current = draft ?? (recordFields.data ? newLayoutDraft(fields, t('page_layouts.default_section')) : null)
  const [clientErrors, setClientErrors] = useState<Record<string, string>>({})
  const [adding, setAdding] = useState<string | null>(null)
  const [announcement, setAnnouncement] = useState('')
  const idempotencyKey = useRef(crypto.randomUUID())
  const save = useMutation({
    mutationFn: (d: LayoutDraft) => {
      if (!layout) return api.post<PageLayout>('/v1/settings/page-layouts', toCreate(entity, d), { idempotencyKey: idempotencyKey.current })
      const changes = toUpdate(layout, d)
      return Object.keys(changes).length ? api.patch<PageLayout>(`/v1/settings/page-layouts/${layout.id}`, changes, { ifMatch: layout.version }) : Promise.resolve(layout)
    },
    onSuccess: async () => {
      idempotencyKey.current = crypto.randomUUID()
      await invalidate()
      onClose()
    },
  })
  // Úprava skryje chyby posledního uložení, aby označené pole neblokovalo další odeslání formuláře.
  const set = (next: LayoutDraft) => {
    setDraft(next)
    setClientErrors({})
    if (save.error) save.reset()
  }
  const serverErrors = save.error instanceof ApiError && save.error.status === 422 ? save.error.fieldErrors() : {}
  const errors = useStableErrors({ ...serverErrors, ...clientErrors })
  if (!current) {
    return (
      <ModalOverlay className={ui.overlay} isOpen onOpenChange={(o) => !o && onClose()} isDismissable>
        <Modal className={`${ui.modal} ${styles.wideModal}`}>
          <Dialog className={ui.dialog}>
            <Heading slot="title">{layout ? t('page_layouts.edit_title', { name: layout.name }) : t('page_layouts.create_title', { entity })}</Heading>
            <Skeleton label={t('common.loading')} />
          </Dialog>
        </Modal>
      </ModalOverlay>
    )
  }
  const placed = placedFields(current)
  const unplaced = fields.filter((f) => !placed.has(f.key) && !f.archived)
  const fieldOf = (key: string) => fields.find((f) => f.key === key)
  // Přesun pole oznámí odečítači obrazovky, protože při ovládání klávesnicí jinak změna pořadí není slyšet.
  const move = (from: { section: number; index: number }, to: { section: number; index: number }) => {
    const field = current.sections[from.section]?.fields[from.index]?.field
    set(moveField(current, from, to))
    if (field) setAnnouncement(t('page_layouts.moved', { field: labels.label(field), section: current.sections[to.section]?.label || String(to.section + 1), position: to.index + 1 }))
  }
  const updateSection = (si: number, patch: Partial<SectionDraft>) => set({ ...current, sections: current.sections.map((s, i) => (i === si ? { ...s, ...patch } : s)) })
  return (
    <ModalOverlay className={ui.overlay} isOpen onOpenChange={(o) => !o && onClose()} isDismissable>
      <Modal className={`${ui.modal} ${styles.wideModal}`}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{layout ? t('page_layouts.edit_title', { name: layout.name }) : t('page_layouts.create_title', { entity })}</Heading>
          <Form
            validationErrors={errors}
            onSubmit={(e) => {
              e.preventDefault()
              const found = layoutDraftErrors(current, fields)
              setClientErrors(Object.fromEntries(found.map((x) => [x.field, t(x.key, textParams(x.params && Array.isArray(x.params.fields) ? { ...x.params, fields: (x.params.fields as string[]).map((k) => labels.label(k)) } : x.params, i18n.list))])))
              if (found.length) return
              save.mutate(current)
            }}
          >
            {save.error && !Object.keys(serverErrors).length ? <ProblemAlert error={save.error} /> : null}
            <div role="status" aria-live="polite" className="visually-hidden">
              {announcement}
            </div>
            <TextField name="name" value={current.name} onChange={(v) => set({ ...current, name: v })} isRequired maxLength={200} className={ui.field} autoFocus>
              <Label>{t('page_layouts.field_name')}</Label>
              <Input />
              <FieldError className={ui.fieldError} />
            </TextField>
            <Checkbox isSelected={current.is_default} onChange={(v) => set({ ...current, is_default: v })} className={ui.checkbox}>
              {t('page_layouts.default_label')}
            </Checkbox>
            <CheckboxGroup value={current.roles} onChange={(v) => set({ ...current, roles: v })} className={ui.field}>
              <Label>{t('page_layouts.field_roles')}</Label>
              <div className={styles.checkRow}>
                {ROLES.map((r) => (
                  <Checkbox key={r} value={r} className={ui.checkbox}>
                    {t('page_layouts.role', { role: r })}
                  </Checkbox>
                ))}
              </div>
              <Text slot="description" className={ui.hint}>
                {t('page_layouts.roles_hint')}
              </Text>
            </CheckboxGroup>
            <TextField name="priority" value={current.priority} onChange={(v) => set({ ...current, priority: v })} className={ui.field}>
              <Label>{t('page_layouts.field_priority')}</Label>
              <Input inputMode="numeric" />
              <Text slot="description" className={ui.hint}>
                {t('page_layouts.priority_hint')}
              </Text>
              <FieldError className={ui.fieldError} />
            </TextField>
            {errors.sections ? <p className={ui.fieldError}>{errors.sections}</p> : null}
            <div className={styles.layoutEditor}>
              {current.sections.map((s, si) => (
                <SectionEditor
                  key={s.id}
                  section={s}
                  index={si}
                  count={current.sections.length}
                  fields={fields}
                  labels={labels}
                  others={others}
                  errors={errors}
                  onChange={(patch) => updateSection(si, patch)}
                  onMove={(to) => set(moveSection(current, si, to))}
                  onRemove={() => set({ ...current, sections: current.sections.filter((_, i) => i !== si) })}
                  onMoveField={move}
                  fieldOf={fieldOf}
                />
              ))}
            </div>
            <div className={styles.rowActions}>
              <Button
                className={ui.button}
                onPress={() => {
                  const n = current.sections.reduce((m, s) => Math.max(m, Number(s.key.match(/(\d+)$/)?.[1] ?? 0)), 0) + 1
                  set({ ...current, sections: [...current.sections, newSection(n)] })
                }}
              >
                {t('page_layouts.add_section')}
              </Button>
            </div>
            {unplaced.length ? (
              <div className={styles.conditionHead}>
                <Select selectedKey={adding} onSelectionChange={(k) => setAdding(String(k))} className={ui.field}>
                  <Label>{t('page_layouts.add_field_label')}</Label>
                  <Button>
                    <SelectValue />
                  </Button>
                  <Popover className={ui.popover}>
                    <ListBox className={ui.listBox} items={unplaced.map((f) => ({ id: f.key, name: labels.label(f.key) }))}>
                      {(o) => (
                        <ListBoxItem id={o.id} className={ui.option}>
                          {o.name}
                        </ListBoxItem>
                      )}
                    </ListBox>
                  </Popover>
                </Select>
                <Button
                  className={ui.button}
                  isDisabled={!adding || !current.sections.length}
                  onPress={() => {
                    if (!adding) return
                    const last = current.sections.length - 1
                    updateSection(last, { fields: [...current.sections[last]!.fields, { field: adding, required: false }] })
                    setAdding(null)
                  }}
                >
                  {t('page_layouts.add_field')}
                </Button>
              </div>
            ) : null}
            <Preview draft={current} labels={labels} />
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

type Labels = ReturnType<typeof useFieldLabels>

function SectionEditor(props: {
  section: SectionDraft
  index: number
  count: number
  fields: RecordField[]
  labels: Labels
  others: Locale[]
  errors: Record<string, string>
  onChange(patch: Partial<SectionDraft>): void
  onMove(to: number): void
  onRemove(): void
  onMoveField(from: { section: number; index: number }, to: { section: number; index: number }): void
  fieldOf(key: string): RecordField | undefined
}) {
  const t = useT()
  const { section: s, index: si, labels } = props
  const name = s.label || t('page_layouts.section_n', { n: si + 1 })
  // Pořadí polí jde měnit přetažením myší a stejně tlačítky Nahoru, Dolů a do sousední sekce, která obslouží klávesnice.
  const { dragAndDropHooks } = useDragAndDrop({
    getItems: (keys) => [...keys].map((k) => ({ 'text/plain': String(k) })),
    onReorder(e) {
      const key = [...e.keys][0]
      const from = s.fields.findIndex((f) => f.field === key)
      let to = s.fields.findIndex((f) => f.field === e.target.key)
      if (from < 0 || to < 0) return
      if (e.target.dropPosition === 'after') to += 1
      if (from < to) to -= 1
      props.onMoveField({ section: si, index: from }, { section: si, index: to })
    },
    renderDropIndicator: (target) => <DropIndicator target={target} className={styles.dropIndicator} />,
  })
  return (
    <fieldset className={styles.layoutSection}>
      <legend>{name}</legend>
      <div className={styles.conditionHead}>
        <TextField value={s.label} onChange={(v) => props.onChange({ label: v })} isRequired maxLength={100} isInvalid={!!props.errors[`sections.${si}.label`]} className={ui.field}>
          <Label>{t('page_layouts.section_label_n', { n: si + 1 })}</Label>
          <Input />
          <FieldError className={ui.fieldError}>{props.errors[`sections.${si}.label`]}</FieldError>
        </TextField>
        {props.others.map((l) => (
          <TextField key={l.code} value={s.label_translations[l.code] ?? ''} onChange={(v) => props.onChange({ label_translations: { ...s.label_translations, [l.code]: v } })} maxLength={100} className={ui.field}>
            <Label>{t('page_layouts.section_label_in', { n: si + 1, language: l.name })}</Label>
            <Input />
          </TextField>
        ))}
        <Select selectedKey={String(s.columns)} onSelectionChange={(k) => props.onChange({ columns: k === '1' ? 1 : 2 })} className={ui.field}>
          <Label>{t('page_layouts.columns_n', { n: si + 1 })}</Label>
          <Button>
            <SelectValue />
          </Button>
          <Popover className={ui.popover}>
            <ListBox className={ui.listBox}>
              <ListBoxItem id="1" className={ui.option}>
                {t('page_layouts.columns', { count: 1 })}
              </ListBoxItem>
              <ListBoxItem id="2" className={ui.option}>
                {t('page_layouts.columns', { count: 2 })}
              </ListBoxItem>
            </ListBox>
          </Popover>
        </Select>
      </div>
      {props.errors[`sections.${si}.fields`] ? <p className={ui.fieldError}>{props.errors[`sections.${si}.fields`]}</p> : null}
      <GridList aria-label={t('page_layouts.fields_of', { section: name })} items={s.fields.map((f) => ({ id: f.field, ...f }))} dragAndDropHooks={dragAndDropHooks} className={styles.layoutItems}>
        {(item) => {
          const fi = s.fields.findIndex((f) => f.field === item.field)
          const f = props.fieldOf(item.field)
          const label = labels.label(item.field)
          const error = props.errors[`sections.${si}.fields.${fi}.field`] ?? props.errors[`sections.${si}.fields.${fi}.required`]
          return (
            <GridListItem id={item.field} textValue={label} className={styles.layoutItem}>
              {/* Úchyt jen pro myš. Klávesnice i odečítač obrazovky přesouvají pole tlačítky níže, která dělají totéž (WCAG 2.5.7). */}
              <span className={styles.grip} aria-hidden="true">
                ⋮⋮
              </span>
              <span className={styles.layoutItemName}>
                {label}
                {f?.create_required ? ` (${t('page_layouts.api_required')})` : ''}
                {error ? <span className={ui.fieldError}> {error}</span> : null}
              </span>
              {f && f.form !== 'none' && !f.create_required ? (
                <Checkbox isSelected={item.required} onChange={(v) => props.onChange({ fields: s.fields.map((x) => (x.field === item.field ? { ...x, required: v } : x)) })} className={ui.checkbox}>
                  {t('page_layouts.required_named', { field: label })}
                </Checkbox>
              ) : null}
              <Button className={ui.button} isDisabled={fi === 0} onPress={() => props.onMoveField({ section: si, index: fi }, { section: si, index: fi - 1 })} aria-label={t('page_layouts.up_named', { field: label })}>
                {t('page_layouts.up')}
              </Button>
              <Button className={ui.button} isDisabled={fi === s.fields.length - 1} onPress={() => props.onMoveField({ section: si, index: fi }, { section: si, index: fi + 1 })} aria-label={t('page_layouts.down_named', { field: label })}>
                {t('page_layouts.down')}
              </Button>
              {si > 0 ? (
                <Button className={ui.button} onPress={() => props.onMoveField({ section: si, index: fi }, { section: si - 1, index: Number.MAX_SAFE_INTEGER })} aria-label={t('page_layouts.to_previous_named', { field: label })}>
                  {t('page_layouts.to_previous')}
                </Button>
              ) : null}
              {si < props.count - 1 ? (
                <Button className={ui.button} onPress={() => props.onMoveField({ section: si, index: fi }, { section: si + 1, index: Number.MAX_SAFE_INTEGER })} aria-label={t('page_layouts.to_next_named', { field: label })}>
                  {t('page_layouts.to_next')}
                </Button>
              ) : null}
              {!f?.create_required ? (
                <Button className={ui.button} onPress={() => props.onChange({ fields: s.fields.filter((x) => x.field !== item.field) })} aria-label={t('page_layouts.remove_named', { field: label })}>
                  {t('page_layouts.remove')}
                </Button>
              ) : null}
            </GridListItem>
          )
        }}
      </GridList>
      <div className={styles.rowActions}>
        <Button className={ui.button} isDisabled={si === 0} onPress={() => props.onMove(si - 1)} aria-label={t('page_layouts.section_up_named', { section: name })}>
          {t('page_layouts.section_up')}
        </Button>
        <Button className={ui.button} isDisabled={si === props.count - 1} onPress={() => props.onMove(si + 1)} aria-label={t('page_layouts.section_down_named', { section: name })}>
          {t('page_layouts.section_down')}
        </Button>
        {props.count > 1 && !s.fields.some((x) => props.fieldOf(x.field)?.create_required) ? (
          <Button className={ui.button} onPress={props.onRemove} aria-label={t('page_layouts.section_remove_named', { section: name })}>
            {t('page_layouts.section_remove')}
          </Button>
        ) : null}
      </div>
    </fieldset>
  )
}

// Náhled rozložení: sekce s popisky polí v jednom nebo dvou sloupcích, jak je uvidí uživatel role na detailu.
function Preview({ draft, labels }: { draft: LayoutDraft; labels: Labels }) {
  const { t, locale } = useI18n()
  return (
    <section className={styles.layoutPreview} aria-labelledby="layout-preview-title">
      <h3 id="layout-preview-title">{t('page_layouts.preview')}</h3>
      {draft.sections.map((s, i) => (
        <div key={s.id}>
          <h4>{localized(s.label, s.label_translations, locale) || t('page_layouts.section_n', { n: i + 1 })}</h4>
          <ul className={`${styles.previewGrid} ${s.columns === 2 ? styles.previewTwo : ''}`}>
            {s.fields.map((f) => (
              <li key={f.field}>{f.required ? t('page_layouts.preview_required', { field: labels.label(f.field) }) : labels.label(f.field)}</li>
            ))}
          </ul>
        </div>
      ))}
      <p className={ui.hint}>{t('page_layouts.preview_hint')}</p>
    </section>
  )
}
