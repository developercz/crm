import { useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Cell, Checkbox, CheckboxGroup, Column, Dialog, FieldError, Form, Heading, Input, Label, ListBox, ListBoxItem, Modal, ModalOverlay, Popover, Row, Select, SelectValue, Tab, TabList, TabPanel, Table, TableBody, TableHeader, Tabs, Text, TextArea, TextField } from 'react-aria-components'
import { DEFAULT_LIMITS, NO_VALUE, type Operator } from '@crm/conditions'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { CustomFieldEntity, Locale, RecordField, ValidationRule, ValidationRuleOperation } from '../../api/types'
import { localized, useI18n, useT } from '../../i18n/I18n'
import { useLegalEntities, usePipelines, usePolicies, useUsers } from '../../api/hooks'
import { RecordMultiPicker, RecordPicker } from '../reports/RecordPicker'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { EmptyState } from '../../components/EmptyState'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { Changed } from './ChangedCell'
import { ENTITIES } from './customFieldRules'
import { useRecordFields } from '../layouts/hooks'
import { useFieldLabels } from '../layouts/labels'
import { useDealCurrencies } from '../deals/currencies'
import { useStableErrors } from '../layouts/useRuleCheck'
import { draftOfRule, editorOperators, newGroup, newPredicate, newRuleDraft, ruleDraftErrors, toCreate, toUpdate, updateNode, type GroupDraft, type NodeDraft, type PredDraft, type RuleDraft } from './ruleEditorModel'
import ui from '../../components/ui.module.css'
import record from '../../components/record.module.css'
import styles from './Settings.module.css'
import { SubmitButton } from '../../components/SubmitButton'

const OPERATIONS: ValidationRuleOperation[] = ['create', 'update', 'transition']

// Parametry textu chyby: seznam vyjmenuje podle jazyka uživatele stejně jako API.
export function textParams(params: Record<string, string | number | string[]> | undefined, list: (items: readonly string[]) => string): Record<string, string | number> | undefined {
  if (!params) return undefined
  return Object.fromEntries(Object.entries(params).map(([k, v]) => [k, Array.isArray(v) ? list(v) : v]))
}

// Validační pravidla firem, kontaktů, leadů a obchodů (ADR-200, ADR-201). Podmínka popisuje chybu: když po zápisu platí,
// zápis se odmítne s textem pravidla u vybraného pole. Pravidlo nepůsobí zpětně, platí od dalšího zápisu záznamu.
export function ValidationRulesPage() {
  const t = useT()
  return (
    <section aria-labelledby="validation-rules-title">
      <h2 id="validation-rules-title">{t('settings.validation_rules')}</h2>
      <p className={ui.hint}>{t('validation_rules.intro')}</p>
      <Tabs className={record.tabs}>
        <TabList aria-label={t('settings.validation_rules')} className={record.tabList}>
          {ENTITIES.map((e) => (
            <Tab key={e} id={e} className={record.tab}>
              {t('custom_fields.entity', { entity: e })}
            </Tab>
          ))}
        </TabList>
        {ENTITIES.map((e) => (
          <TabPanel key={e} id={e} className={record.panel}>
            <RuleList entity={e} />
          </TabPanel>
        ))}
      </Tabs>
    </section>
  )
}

const useRules = (entity: CustomFieldEntity) => {
  const api = useApi()
  return useQuery({ queryKey: ['validation-rules', 'admin', entity], queryFn: () => api.get<{ items: ValidationRule[] }>('/v1/settings/validation-rules', { entity }) })
}

function useInvalidate() {
  const queryClient = useQueryClient()
  // Seznam pro správu i aktivní pravidla formulářů (okamžitá zpětná vazba).
  return () => queryClient.invalidateQueries({ queryKey: ['validation-rules'] })
}

function RuleList({ entity }: { entity: CustomFieldEntity }) {
  const i18n = useI18n()
  const { t, locale } = i18n
  const rules = useRules(entity)
  const [edited, setEdited] = useState<ValidationRule | 'new' | null>(null)
  const [toggling, setToggling] = useState<ValidationRule | null>(null)
  const items = rules.data?.items ?? []
  return (
    <>
      <div className={ui.toolbar}>
        <span />
        <Button className={ui.button} onPress={() => setEdited('new')}>
          {t('validation_rules.create')}
        </Button>
      </div>
      {rules.isPending ? (
        <Skeleton label={t('common.loading')} />
      ) : rules.error ? (
        <ProblemAlert error={rules.error} />
      ) : !items.length ? (
        <EmptyState text={t('validation_rules.empty')} />
      ) : (
        <div className={ui.tableContainer}>
          <Table aria-label={t('validation_rules.list', { entity })} className={ui.table}>
            <TableHeader>
              <Column isRowHeader>{t('validation_rules.field_name')}</Column>
              <Column>{t('validation_rules.field_operations')}</Column>
              <Column>{t('common.status')}</Column>
              <Column>{t('mail.changed')}</Column>
              <Column>{t('attachments.field_actions')}</Column>
            </TableHeader>
            <TableBody items={items} dependencies={[locale]}>
              {(r) => (
                <Row id={r.id}>
                  <Cell>{r.name}</Cell>
                  <Cell>{i18n.list(r.operations.map((o) => t('validation_rules.operation', { operation: o })))}</Cell>
                  <Cell>{r.active ? t('validation_rules.active') : t('validation_rules.inactive')}</Cell>
                  <Cell>
                    <Changed by={r.changed_by ?? null} at={r.changed_at ?? null} />
                  </Cell>
                  <Cell>
                    <div className={styles.rowActions}>
                      <Button className={ui.button} onPress={() => setEdited(r)} aria-label={t('validation_rules.edit_named', { name: r.name })}>
                        {t('common.edit')}
                      </Button>
                      <Button className={ui.button} onPress={() => setToggling(r)} aria-label={t(r.active ? 'validation_rules.deactivate_named' : 'validation_rules.activate_named', { name: r.name })}>
                        {r.active ? t('validation_rules.deactivate') : t('validation_rules.activate')}
                      </Button>
                    </div>
                  </Cell>
                </Row>
              )}
            </TableBody>
          </Table>
        </div>
      )}
      {edited ? <RuleDialog entity={entity} rule={edited === 'new' ? null : edited} onClose={() => setEdited(null)} /> : null}
      {toggling ? <ToggleDialog rule={toggling} onClose={() => setToggling(null)} /> : null}
    </>
  )
}

function ToggleDialog({ rule, onClose }: { rule: ValidationRule; onClose(): void }) {
  const t = useT()
  const api = useApi()
  const invalidate = useInvalidate()
  const change = useMutation({
    mutationFn: () => api.patch<ValidationRule>(`/v1/settings/validation-rules/${rule.id}`, { active: !rule.active }, { ifMatch: rule.version }),
    onSuccess: async () => {
      await invalidate()
      onClose()
    },
  })
  return (
    <ConfirmDialog
      isOpen
      onOpenChange={(o) => !o && onClose()}
      title={t(rule.active ? 'validation_rules.deactivate_title' : 'validation_rules.activate_title', { name: rule.name })}
      text={t(rule.active ? 'validation_rules.deactivate_text' : 'validation_rules.activate_text')}
      action={rule.active ? t('validation_rules.deactivate') : t('validation_rules.activate')}
      pending={change.isPending}
      error={change.error}
      onConfirm={() => change.mutate()}
      onReload={() => void invalidate().then(onClose)}
    />
  )
}

function RuleDialog({ entity, rule, onClose }: { entity: CustomFieldEntity; rule: ValidationRule | null; onClose(): void }) {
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
  const [draft, setDraft] = useState<RuleDraft | null>(rule ? null : newRuleDraft())
  const current = draft ?? (rule && recordFields.data ? draftOfRule(rule, fields, i18n) : null)
  const [clientErrors, setClientErrors] = useState<Record<string, string>>({})
  const idempotencyKey = useRef(crypto.randomUUID())

  const save = useMutation({
    mutationFn: ({ d, condition }: { d: RuleDraft; condition: ReturnType<typeof ruleDraftErrors>['condition'] }) => {
      if (!rule) return api.post<ValidationRule>('/v1/settings/validation-rules', toCreate(entity, d, condition), { idempotencyKey: idempotencyKey.current })
      const changes = toUpdate(rule, d, condition)
      return Object.keys(changes).length ? api.patch<ValidationRule>(`/v1/settings/validation-rules/${rule.id}`, changes, { ifMatch: rule.version }) : Promise.resolve(rule)
    },
    onSuccess: async () => {
      idempotencyKey.current = crypto.randomUUID()
      await invalidate()
      onClose()
    },
  })
  // Úprava pravidla skryje chyby posledního uložení. Neplatné pole by jinak zůstalo označené a blokovalo další odeslání formuláře.
  const set = (patch: Partial<RuleDraft>) => {
    setDraft({ ...current!, ...patch })
    setClientErrors({})
    if (save.error) save.reset()
  }
  const serverErrors = save.error instanceof ApiError && save.error.status === 422 ? save.error.fieldErrors() : {}
  const errors = useStableErrors({ ...serverErrors, ...clientErrors })
  const choosable = fields.filter((f) => !f.archived || f.key === current?.error_field)
  const limits = { ...DEFAULT_LIMITS, maxNodes: Number(policies.data?.values.validation_rule_max_nodes ?? DEFAULT_LIMITS.maxNodes) }
  return (
    <ModalOverlay className={ui.overlay} isOpen onOpenChange={(o) => !o && onClose()} isDismissable>
      <Modal className={`${ui.modal} ${styles.wideModal}`}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{rule ? t('validation_rules.edit_title', { name: rule.name }) : t('validation_rules.create_title', { entity })}</Heading>
          {!current ? (
            <Skeleton label={t('common.loading')} />
          ) : (
            <Form
              validationErrors={errors}
              onSubmit={(e) => {
                e.preventDefault()
                const { errors: found, condition } = ruleDraftErrors(current, entity, fields, limits, i18n)
                setClientErrors(Object.fromEntries(found.map((x) => [x.field, t(x.key, textParams(x.params, i18n.list))])))
                if (found.length) return
                save.mutate({ d: current, condition })
              }}
            >
              {save.error && !Object.keys(serverErrors).length ? <ProblemAlert error={save.error} /> : null}
              <TextField name="name" value={current.name} onChange={(v) => set({ name: v })} isRequired maxLength={200} className={ui.field} autoFocus>
                <Label>{t('validation_rules.field_name')}</Label>
                <Input />
                <FieldError className={ui.fieldError} />
              </TextField>
              <TextField name="description" value={current.description} onChange={(v) => set({ description: v })} maxLength={1000} className={ui.field}>
                <Label>{t('validation_rules.field_description')}</Label>
                <TextArea rows={2} />
                <FieldError className={ui.fieldError} />
              </TextField>
              <CheckboxGroup
                value={current.operations}
                onChange={(v) => set({ operations: v as ValidationRuleOperation[] })}
                isInvalid={!!errors.operations}
                className={ui.field}
              >
                <Label>{t('validation_rules.field_operations')}</Label>
                <div className={styles.checkRow}>
                  {OPERATIONS.filter((o) => o !== 'transition' || entity === 'lead' || entity === 'deal').map((o) => (
                    <Checkbox key={o} value={o} className={ui.checkbox}>
                      {t('validation_rules.operation', { operation: o })}
                    </Checkbox>
                  ))}
                </div>
                <Text slot="description" className={ui.hint}>
                  {t('validation_rules.operations_hint')}
                </Text>
                <FieldError className={ui.fieldError}>{errors.operations}</FieldError>
              </CheckboxGroup>
              <fieldset className={styles.conditionBox}>
                <legend>{t('validation_rules.condition')}</legend>
                <p className={ui.hint}>{t('validation_rules.condition_hint')}</p>
                {errors.condition ? <p className={ui.fieldError}>{errors.condition}</p> : null}
                <GroupEditor entity={entity} group={current.root} path="condition" root fields={fields} labels={labels} errors={errors} onChange={(root) => set({ root })} />
              </fieldset>
              <Select selectedKey={current.error_field || null} onSelectionChange={(k) => set({ error_field: String(k) })} isRequired isInvalid={!!errors.error_field} className={ui.field}>
                <Label>{t('validation_rules.field_error_field')}</Label>
                <Button>
                  <SelectValue />
                </Button>
                <Text slot="description" className={ui.hint}>
                  {t('validation_rules.error_field_hint')}
                </Text>
                <FieldError className={ui.fieldError}>{errors.error_field}</FieldError>
                <Popover className={ui.popover}>
                  <ListBox className={ui.listBox} items={choosable.map((f) => ({ id: f.key, name: labels.label(f.key) }))}>
                    {(o) => (
                      <ListBoxItem id={o.id} className={ui.option}>
                        {o.name}
                      </ListBoxItem>
                    )}
                  </ListBox>
                </Popover>
              </Select>
              <TextField name="message" value={current.message} onChange={(v) => set({ message: v })} isRequired maxLength={300} className={ui.field}>
                <Label>{t('validation_rules.field_message')}</Label>
                <Input />
                <FieldError className={ui.fieldError} />
              </TextField>
              {others.map((l) => (
                <TextField
                  key={l.code}
                  name={`message_translations.${l.code}`}
                  value={current.message_translations[l.code] ?? ''}
                  onChange={(v) => set({ message_translations: { ...current.message_translations, [l.code]: v } })}
                  maxLength={300}
                  className={ui.field}
                >
                  <Label>{t('validation_rules.message_in', { language: l.name })}</Label>
                  <Input />
                  <FieldError className={ui.fieldError} />
                </TextField>
              ))}
              <Checkbox isSelected={current.active} onChange={(v) => set({ active: v })} className={ui.checkbox}>
                {t('validation_rules.active_label')}
              </Checkbox>
              <p className={ui.hint}>{t('validation_rules.not_retroactive')}</p>
              <div className={ui.actions}>
                <Button className={ui.button} slot="close">
                  {t('common.cancel')}
                </Button>
                <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={save.isPending}>
                  {t('common.save')}
                </SubmitButton>
              </div>
            </Form>
          )}
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}

type Labels = ReturnType<typeof useFieldLabels>
type EditorProps = { entity: CustomFieldEntity; fields: RecordField[]; labels: Labels; errors: Record<string, string> }

function GroupEditor({ group, path, root, onChange, ...p }: EditorProps & { group: GroupDraft; path: string; root?: boolean; onChange(g: GroupDraft): void; onRemove?(): void }) {
  const t = useT()
  const inner = group.negate ? `${path}.not` : path
  const at = `${inner}.${group.mode}`
  const update = (id: string, fn: (n: NodeDraft) => NodeDraft | null) => onChange(updateNode(group, id, fn))
  return (
    <div className={styles.conditionGroup} role="group" aria-label={t(root ? 'validation_rules.group_root' : 'validation_rules.group')}>
      <div className={styles.conditionHead}>
        <Select selectedKey={group.mode} onSelectionChange={(k) => onChange({ ...group, mode: k as 'all' | 'any' })} className={ui.field}>
          <Label>{t('validation_rules.group_mode_label')}</Label>
          <Button>
            <SelectValue />
          </Button>
          <Popover className={ui.popover}>
            <ListBox className={ui.listBox}>
              <ListBoxItem id="all" className={ui.option}>
                {t('validation_rules.mode_all')}
              </ListBoxItem>
              <ListBoxItem id="any" className={ui.option}>
                {t('validation_rules.mode_any')}
              </ListBoxItem>
            </ListBox>
          </Popover>
        </Select>
        <Checkbox isSelected={group.negate} onChange={(v) => onChange({ ...group, negate: v })} className={ui.checkbox}>
          {t('validation_rules.negate')}
        </Checkbox>
      </div>
      {p.errors[at] ? <p className={ui.fieldError}>{p.errors[at]}</p> : null}
      <ol className={styles.conditionList}>
        {group.children.map((c, i) => (
          <li key={c.id}>
            {c.kind === 'group' ? (
              <GroupEditor {...p} group={c} path={`${at}.${i}`} onChange={(g) => update(c.id, () => g)} />
            ) : (
              <PredicateEditor {...p} pred={c} path={`${at}.${i}`} n={i + 1} onChange={(n) => update(c.id, () => n)} />
            )}
            {group.children.length > 1 ? (
              <Button className={ui.button} onPress={() => update(c.id, () => null)} aria-label={t(c.kind === 'group' ? 'validation_rules.remove_group_n' : 'validation_rules.remove_condition_n', { n: i + 1 })}>
                {t('validation_rules.remove')}
              </Button>
            ) : null}
          </li>
        ))}
      </ol>
      <div className={styles.rowActions}>
        <Button className={ui.button} onPress={() => onChange({ ...group, children: [...group.children, newPredicate()] })}>
          {t('validation_rules.add_condition')}
        </Button>
        <Button className={ui.button} onPress={() => onChange({ ...group, children: [...group.children, newGroup('any')] })}>
          {t('validation_rules.add_group')}
        </Button>
      </div>
    </div>
  )
}

function PredicateEditor({ pred, path, n, onChange, entity, fields, labels, errors }: EditorProps & { pred: PredDraft; path: string; n: number; onChange(p: PredDraft): void }) {
  const i18n = useI18n()
  const { t } = i18n
  const field = fields.find((f) => f.key === pred.field)
  const ops = editorOperators(field)
  const err = (k: string) => errors[`${path}.${k}`]
  const choosable = fields.filter((f) => !f.archived || f.key === pred.field)
  return (
    <div className={styles.conditionRow} role="group" aria-label={t('validation_rules.condition_n', { n })}>
      <Select
        selectedKey={pred.field || null}
        onSelectionChange={(k) => onChange({ ...pred, field: String(k), op: '', text: '', text2: '', list: [], relative: false })}
        isInvalid={!!err('field')}
        className={ui.field}
      >
        <Label>{t('validation_rules.field_label_n', { n })}</Label>
        <Button>
          <SelectValue />
        </Button>
        <FieldError className={ui.fieldError}>{err('field')}</FieldError>
        <Popover className={ui.popover}>
          <ListBox className={ui.listBox} items={choosable.map((f) => ({ id: f.key, name: labels.label(f.key) }))}>
            {(o) => (
              <ListBoxItem id={o.id} className={ui.option}>
                {o.name}
              </ListBoxItem>
            )}
          </ListBox>
        </Popover>
      </Select>
      <Select selectedKey={pred.op || null} onSelectionChange={(k) => onChange({ ...pred, op: k as Operator, list: [] })} isDisabled={!field} isInvalid={!!err('op')} className={ui.field}>
        <Label>{t('validation_rules.op_label_n', { n })}</Label>
        <Button>
          <SelectValue />
        </Button>
        {field?.type === 'ref' && !field.ref ? <Text slot="description" className={ui.hint}>{t('validation_rules.ref_hint')}</Text> : null}
        <FieldError className={ui.fieldError}>{err('op')}</FieldError>
        <Popover className={ui.popover}>
          <ListBox className={ui.listBox} items={ops.map((o) => ({ id: o }))}>
            {(o) => (
              <ListBoxItem id={o.id} className={ui.option}>
                {t('validation_rules.op', { op: o.id })}
              </ListBoxItem>
            )}
          </ListBox>
        </Popover>
      </Select>
      {field && pred.op && !NO_VALUE.includes(pred.op) ? <ValueEditor entity={entity} field={field} pred={pred} path={path} n={n} labels={labels} errors={errors} onChange={onChange} /> : null}
      {field && pred.op && pred.op !== 'changed' ? (
        <Checkbox isSelected={pred.previous} onChange={(v) => onChange({ ...pred, previous: v })} className={ui.checkbox}>
          {t('validation_rules.previous_n', { n })}
        </Checkbox>
      ) : null}
      {err('previous') ? <p className={ui.fieldError}>{err('previous')}</p> : null}
    </div>
  )
}

// Výběr záznamu pro podmínku nad odkazem (ADR-209). Firma, kontakt, lead a obchod hledáním v rozsahu dat, popisek uloženého
// id z popisků vlastních polí, takže záznam mimo rozsah nebo po výmazu je nedostupný. Fáze, pipeline a právní subjekt
// ze seznamu, id, které v seznamu už není, editor ukáže jako nedostupný záznam.
function RefValue({ kind, list, pred, label, error, onChange }: { kind: NonNullable<RecordField['ref']>; list: boolean; pred: PredDraft; label: string; error: string | null; onChange(p: PredDraft): void }) {
  const i18n = useI18n()
  const { t } = i18n
  const pipelines = usePipelines(kind === 'stage' || kind === 'pipeline')
  const entities = useLegalEntities()
  if (kind === 'account' || kind === 'contact' || kind === 'lead' || kind === 'deal') {
    return list ? (
      <RecordMultiPicker kind={kind} label={label} value={pred.list} onChange={(ids) => onChange({ ...pred, list: ids })} error={error} labelSource="custom-fields" />
    ) : (
      <RecordPicker kind={kind} label={label} value={pred.text || null} onChange={(id) => onChange({ ...pred, text: id ?? '' })} error={error} labelSource="custom-fields" className={ui.field} />
    )
  }
  const loc = (name: string, tr: Record<string, string> | undefined) => localized(name, tr, i18n.locale)
  const known =
    kind === 'pipeline'
      ? pipelines.pipelines.map((p) => ({ id: p.id, name: loc(p.name, p.name_translations) }))
      : kind === 'stage'
        ? pipelines.pipelines.flatMap((p) => p.stages.map((s) => ({ id: s.id, name: `${loc(p.name, p.name_translations)} · ${loc(s.name, s.name_translations)}` })))
        : (entities.data?.items ?? []).map((e) => ({ id: e.id, name: e.name }))
  const loaded = kind === 'legal_entity' ? !!entities.data : !pipelines.isPending
  const chosen = list ? pred.list : pred.text ? [pred.text] : []
  const items = [...known, ...chosen.filter((id) => loaded && !known.some((k) => k.id === id)).map((id) => ({ id, name: t('validation_rules.record_unavailable') }))]
  if (list) {
    return (
      <CheckboxGroup value={pred.list} onChange={(v) => onChange({ ...pred, list: v })} isInvalid={!!error} className={ui.field}>
        <Label>{label}</Label>
        <div className={styles.checkRow}>
          {items.map((o) => (
            <Checkbox key={o.id} value={o.id} className={ui.checkbox}>
              {o.name}
            </Checkbox>
          ))}
        </div>
        <FieldError className={ui.fieldError}>{error}</FieldError>
      </CheckboxGroup>
    )
  }
  return (
    <Select selectedKey={pred.text || null} onSelectionChange={(k) => onChange({ ...pred, text: String(k) })} isInvalid={!!error} className={ui.field}>
      <Label>{label}</Label>
      <Button>
        <SelectValue />
      </Button>
      <FieldError className={ui.fieldError}>{error}</FieldError>
      <Popover className={ui.popover}>
        <ListBox className={ui.listBox} items={items}>
          {(o) => (
            <ListBoxItem id={o.id} className={ui.option}>
              {o.name}
            </ListBoxItem>
          )}
        </ListBox>
      </Popover>
    </Select>
  )
}

function ValueEditor({ field, pred, path, n, labels, errors, onChange }: { entity: CustomFieldEntity; field: RecordField; pred: PredDraft; path: string; n: number; labels: Labels; errors: Record<string, string>; onChange(p: PredDraft): void }) {
  const i18n = useI18n()
  const { t } = i18n
  const { users } = useUsers(field.type === 'user')
  const currencies = useDealCurrencies()
  const err = errors[`${path}.value`] ?? Object.entries(errors).find(([k]) => k.startsWith(`${path}.value.`))?.[1]
  const label = t('validation_rules.value_label_n', { n })
  const options =
    field.type === 'user' ? users.map((u) => ({ id: u.id, name: u.display_name })) : (field.values ?? []).map((v) => ({ id: v, name: labels.valueLabel(field, v) }))
  const list = pred.op === 'in' || pred.op === 'not_in'
  // Odkaz na záznam vybraný hledáním nebo ze seznamu, pravidlo uloží jen id (ADR-209).
  if (field.type === 'ref' && field.ref) return <RefValue kind={field.ref} list={list} pred={pred} label={label} error={err ?? null} onChange={onChange} />
  // Uživatel, který v seznamu aktivních už není, zůstane vybraný jako nedostupný záznam.
  const missingUsers = field.type === 'user' ? (list ? pred.list : pred.text ? [pred.text] : []).filter((id) => users.length && !users.some((u) => u.id === id)) : []
  options.push(...missingUsers.map((id) => ({ id, name: t('validation_rules.record_unavailable') })))
  if (list && (field.type === 'enum' || field.type === 'multi_enum' || field.type === 'user')) {
    return (
      <CheckboxGroup value={pred.list} onChange={(v) => onChange({ ...pred, list: v })} isInvalid={!!err} className={ui.field}>
        <Label>{label}</Label>
        <div className={styles.checkRow}>
          {options.map((o) => (
            <Checkbox key={o.id} value={o.id} className={ui.checkbox}>
              {o.name}
            </Checkbox>
          ))}
        </div>
        <FieldError className={ui.fieldError}>{err}</FieldError>
      </CheckboxGroup>
    )
  }
  if (field.type === 'enum' || field.type === 'user' || field.type === 'boolean') {
    const items = field.type === 'boolean' ? [{ id: 'true', name: t('custom_fields.bool', { value: 'true' }) }, { id: 'false', name: t('custom_fields.bool', { value: 'false' }) }] : options
    return (
      <Select selectedKey={pred.text || null} onSelectionChange={(k) => onChange({ ...pred, text: String(k) })} isInvalid={!!err} className={ui.field}>
        <Label>{label}</Label>
        <Button>
          <SelectValue />
        </Button>
        <FieldError className={ui.fieldError}>{err}</FieldError>
        <Popover className={ui.popover}>
          <ListBox className={ui.listBox} items={items}>
            {(o) => (
              <ListBoxItem id={o.id} className={ui.option}>
                {o.name}
              </ListBoxItem>
            )}
          </ListBox>
        </Popover>
      </Select>
    )
  }
  const input = (value: string, setValue: (v: string) => void, name: string, inputLabel: string) => (
    <TextField
      value={value}
      onChange={setValue}
      type={field.type === 'date' && !pred.relative ? 'date' : field.type === 'datetime' ? 'datetime-local' : 'text'}
      isInvalid={!!err}
      className={ui.field}
      aria-describedby={undefined}
      name={name}
    >
      <Label>{inputLabel}</Label>
      <Input inputMode={field.type === 'number' || field.type === 'money' || pred.relative ? 'decimal' : undefined} />
      {field.type === 'string' && list ? <Text slot="description" className={ui.hint}>{t('validation_rules.list_hint')}</Text> : null}
      <FieldError className={ui.fieldError}>{err}</FieldError>
    </TextField>
  )
  return (
    <div className={styles.valueRow}>
      {field.type === 'date' ? (
        <Checkbox isSelected={pred.relative} onChange={(v) => onChange({ ...pred, relative: v, text: '', text2: '' })} className={ui.checkbox}>
          {t('validation_rules.relative_n', { n })}
        </Checkbox>
      ) : null}
      {input(pred.text, (v) => onChange({ ...pred, text: v }), `${path}.value`, pred.op === 'between' ? t('validation_rules.value_from_n', { n }) : pred.relative ? t('validation_rules.relative_days_n', { n }) : label)}
      {pred.op === 'between' ? input(pred.text2, (v) => onChange({ ...pred, text2: v }), `${path}.value.1`, t('validation_rules.value_to_n', { n })) : null}
      {field.type === 'money' ? (
        <Select selectedKey={pred.currency} onSelectionChange={(k) => onChange({ ...pred, currency: String(k) })} className={ui.field}>
          <Label>{t('validation_rules.currency_n', { n })}</Label>
          <Button>
            <SelectValue />
          </Button>
          <Popover className={ui.popover}>
            <ListBox className={ui.listBox} items={[...new Set([...currencies.allowed, pred.currency])].map((c) => ({ id: c }))}>
              {(o) => (
                <ListBoxItem id={o.id} className={ui.option}>
                  {o.id}
                </ListBoxItem>
              )}
            </ListBox>
          </Popover>
        </Select>
      ) : null}
    </div>
  )
}
