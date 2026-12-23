import { useState } from 'react'
import { Link, useParams } from 'react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Cell, Checkbox, Column, Form, Input, Label, ListBox, ListBoxItem, Popover, Row, Select, SelectValue, Table, TableBody, TableHeader, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { ProcessDefinition, ProcessDefinitionWrite } from '../../api/types'
import { useUsers } from '../../api/hooks'
import { localized, useI18n, useT } from '../../i18n/I18n'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { ConflictAlert } from '../../components/ConflictAlert'
import { NotFound } from '../../components/NotFound'
import { definitionIssues, type DefStage } from './definitionRules'
import { Changed } from './ChangedCell'
import ui from '../../components/ui.module.css'
import styles from './Settings.module.css'
import { SubmitButton } from '../../components/SubmitButton'

const ROLES = ['admin', 'manager', 'sales', 'service', 'readonly', 'bi', 'legal'] as const
const OUTCOMES = ['none', 'completed', 'approved', 'rejected', 'cancelled'] as const
const NOBODY = 'nobody'
const useDefinitions = () => {
  const api = useApi()
  return useQuery({ queryKey: ['process-definitions'], queryFn: () => api.get<{ items: ProcessDefinition[] }>('/v1/process-definitions') })
}

// Definice podprocesů (UX 12, ADR-54). Každé uložení vytvoří novou verzi, běžící podprocesy dobíhají na své verzi.
export function DefinitionsPage() {
  const t = useT()
  const { locale } = useI18n()
  const defs = useDefinitions()
  return (
    <section aria-labelledby="definitions-title">
      <h2 id="definitions-title">{t('settings.definitions')}</h2>
      {defs.isPending ? (
        <Skeleton label={t('common.loading')} />
      ) : defs.error ? (
        <ProblemAlert error={defs.error} />
      ) : (
        <div className={ui.tableContainer}>
          <Table aria-labelledby="definitions-title" className={ui.table}>
            <TableHeader>
              <Column isRowHeader>{t('work.field_type')}</Column>
              <Column>{t('pipelines.field_name')}</Column>
              <Column>{t('pipelines.field_stages')}</Column>
              <Column>{t('definitions.version')}</Column>
              <Column>{t('mail.changed')}</Column>
            </TableHeader>
            <TableBody items={defs.data.items} dependencies={[locale]}>
              {(d) => (
                <Row id={d.id} href={`/settings/definitions/${d.id}`}>
                  <Cell>{t('processes.type', { type: d.type })}</Cell>
                  <Cell>{localized(d.name, d.name_translations, locale)}</Cell>
                  <Cell>
                    {[...d.stages]
                      .sort((a, b) => a.order - b.order)
                      .map((s) => localized(s.name, s.name_translations, locale))
                      .join(' → ')}
                  </Cell>
                  <Cell>{d.version}</Cell>
                  <Cell>
                    <Changed by={d.changed_by} at={d.changed_at} />
                  </Cell>
                </Row>
              )}
            </TableBody>
          </Table>
        </div>
      )}
    </section>
  )
}

export function DefinitionEditorPage() {
  const { id } = useParams<{ id: string }>()
  const t = useT()
  const defs = useDefinitions()
  // Potvrzení drží stránka, protože editor se po uložení nové verze vytvoří znovu.
  const [savedVersion, setSavedVersion] = useState<number | null>(null)
  if (defs.isPending) return <Skeleton lines={6} label={t('common.loading')} />
  const def = defs.data?.items.find((d) => d.id === id)
  return def ? <DefinitionEditor key={`${def.id}-${def.version}`} def={def} saved={savedVersion === def.version} onSaved={setSavedVersion} /> : <NotFound />
}

let counter = 0

function DefinitionEditor({ def, saved, onSaved }: { def: ProcessDefinition; saved: boolean; onSaved(version: number): void }) {
  const t = useT()
  const api = useApi()
  const { users } = useUsers()
  const queryClient = useQueryClient()
  const [name, setName] = useState(def.name)
  const [attachable, setAttachable] = useState<string[]>([...def.attachable_to])
  const [resolverRoles, setResolverRoles] = useState<string[]>([...(def.resolver_roles ?? [])])
  const [stages, setStages] = useState<DefStage[]>(() => [...def.stages].sort((a, b) => a.order - b.order).map((s) => ({ ...s, key: s.id })))
  // Úrovně schválení slevy určují pravidla slev, fáze se neupravují (ProcessDefinitionWrite).
  const fixedStages = def.type === 'discount_approval'
  const issues = definitionIssues(def.type, stages, attachable, resolverRoles)
  const save = useMutation({
    mutationFn: (body: ProcessDefinitionWrite) => api.put<ProcessDefinition>(`/v1/process-definitions/${def.id}`, body, { ifMatch: def.version }),
    onSuccess: async (updated) => {
      onSaved(updated.version)
      await queryClient.invalidateQueries({ queryKey: ['process-definitions'] })
    },
  })
  const conflict = save.error instanceof ApiError && save.error.status === 412
  const update = (key: string, change: Partial<DefStage>) => setStages((all) => all.map((s) => (s.key === key ? { ...s, ...change } : s)))
  const moveBy = (index: number, delta: number) =>
    setStages((all) => {
      const next = [...all]
      const [item] = next.splice(index, 1)
      next.splice(index + delta, 0, item!)
      return next
    })
  const parents = def.type === 'discount_approval' ? ['deal'] : ['lead', 'deal']

  return (
    <section aria-labelledby="definition-title">
      <p>
        <Link to="/settings/definitions">{t('definitions.back')}</Link>
      </p>
      <h2 id="definition-title">{t('definitions.edit_title', { type: t('processes.type', { type: def.type }), version: def.version })}</h2>
      <p className={ui.hint}>{t('definitions.version_hint')}</p>
      {saved ? (
        <p role="status" className={styles.pending}>
          {t('definitions.saved')}
        </p>
      ) : null}
      {conflict ? (
        <ConflictAlert
          onReload={() => {
            save.reset()
            void queryClient.invalidateQueries({ queryKey: ['process-definitions'] })
          }}
        />
      ) : (
        <ProblemAlert error={save.error} listErrors />
      )}
      <Form
        onSubmit={(e) => {
          e.preventDefault()
          if (issues.length) return
          save.mutate({
            name: name.trim(),
            attachable_to: attachable as ProcessDefinitionWrite['attachable_to'],
            // Pořadí rolí podle výčtu, aby nová verze nevznikla jen přeskládáním výběru.
            resolver_roles: ROLES.filter((r) => resolverRoles.includes(r)),
            stages: stages.map(({ key: _key, ...s }, i) => ({ ...s, name: s.name.trim(), order: (i + 1) * 10 })),
          })
        }}
      >
        <TextField value={name} onChange={setName} isRequired maxLength={200} className={ui.field}>
          <Label>{t('pipelines.field_name')}</Label>
          <Input />
        </TextField>
        <fieldset className={ui.field}>
          <legend>{t('definitions.attachable_to')}</legend>
          {parents.map((p) => (
            <Checkbox key={p} className={ui.checkbox} isSelected={attachable.includes(p)} onChange={(v) => setAttachable((a) => (v ? [...a, p] : a.filter((x) => x !== p)))}>
              {t('definitions.parent', { parent: p })}
            </Checkbox>
          ))}
        </fieldset>
        {/* Role řešitelů fází (ADR-175). Schvalovatele slev určují pravidla slev, proto je schválení slevy nemá. */}
        {!fixedStages ? (
          <fieldset className={ui.field} aria-describedby="resolver-roles-hint">
            <legend>{t('definitions.resolver_roles')}</legend>
            <p id="resolver-roles-hint" className={ui.hint}>
              {t('definitions.resolver_roles_hint')}
            </p>
            {ROLES.map((r) => (
              <Checkbox key={r} className={ui.checkbox} isSelected={resolverRoles.includes(r)} onChange={(v) => setResolverRoles((all) => (v ? [...all, r] : all.filter((x) => x !== r)))}>
                {t('roles.role', { role: r })}
              </Checkbox>
            ))}
          </fieldset>
        ) : null}
        <h3>{t('pipelines.field_stages')}</h3>
        {fixedStages ? <p className={ui.hint}>{t('definitions.approval_hint')}</p> : null}
        <ol className={styles.stages}>
          {stages.map((s, i) => {
            const label = s.name || t('pipelines.stage_n', { n: i + 1 })
            const assignee = s.assignee_user_id ? `user:${s.assignee_user_id}` : s.assignee_role ? `role:${s.assignee_role}` : NOBODY
            return (
              <li key={s.key} className={styles.stage} aria-label={label}>
                <TextField value={s.name} onChange={(v) => update(s.key, { name: v })} isRequired maxLength={100} isDisabled={fixedStages} className={ui.field}>
                  <Label>{t('pipelines.stage_name')}</Label>
                  <Input />
                </TextField>
                <Select
                  selectedKey={assignee}
                  isDisabled={fixedStages}
                  onSelectionChange={(k) => {
                    const v = String(k)
                    update(s.key, {
                      assignee_role: v.startsWith('role:') ? (v.slice(5) as DefStage['assignee_role']) : null,
                      assignee_user_id: v.startsWith('user:') ? v.slice(5) : null,
                    })
                  }}
                  className={ui.field}
                >
                  <Label>{t('definitions.assignee')}</Label>
                  <Button>
                    <SelectValue />
                  </Button>
                  <Popover className={ui.popover}>
                    <ListBox className={ui.listBox}>
                      <ListBoxItem id={NOBODY} className={ui.option}>
                        {t('definitions.assignee_on_start')}
                      </ListBoxItem>
                      {ROLES.map((r) => (
                        <ListBoxItem key={r} id={`role:${r}`} className={ui.option}>
                          {t('processes.role_queue', { role: t('roles.role', { role: r }) })}
                        </ListBoxItem>
                      ))}
                      {users.map((u) => (
                        <ListBoxItem key={u.id} id={`user:${u.id}`} className={ui.option}>
                          {u.display_name}
                        </ListBoxItem>
                      ))}
                    </ListBox>
                  </Popover>
                </Select>
                <TextField
                  value={s.sla_hours ? String(s.sla_hours) : ''}
                  onChange={(v) => /^\d{0,4}$/.test(v) && update(s.key, { sla_hours: v ? Number(v) : null })}
                  isDisabled={fixedStages}
                  className={ui.field}
                >
                  <Label>{t('discounts.field_sla')}</Label>
                  <Input inputMode="numeric" />
                </TextField>
                <Button className={ui.button} isDisabled={fixedStages || i === 0} onPress={() => moveBy(i, -1)} aria-label={t('pipelines.move_up', { name: label })}>
                  ↑
                </Button>
                <Button className={ui.button} isDisabled={fixedStages || i === stages.length - 1} onPress={() => moveBy(i, 1)} aria-label={t('pipelines.move_down', { name: label })}>
                  ↓
                </Button>
                {s.id || fixedStages ? (
                  <span />
                ) : (
                  <Button className={ui.button} onPress={() => setStages((all) => all.filter((x) => x.key !== s.key))} aria-label={t('pipelines.remove', { name: label })}>
                    ✕
                  </Button>
                )}
                <div className={styles.stageFlags}>
                  <Checkbox className={ui.checkbox} isSelected={!!s.can_reject} isDisabled={fixedStages} onChange={(v) => update(s.key, { can_reject: v })}>
                    {t('definitions.can_reject')}
                  </Checkbox>
                  {def.type === 'legal_review' ? (
                    <Checkbox className={ui.checkbox} isSelected={s.completion === 'signature'} onChange={(v) => update(s.key, { completion: v ? 'signature' : 'manual' })}>
                      {t('definitions.signature')}
                    </Checkbox>
                  ) : null}
                  <Select selectedKey={s.terminal_outcome ?? 'none'} isDisabled={fixedStages} onSelectionChange={(k) => update(s.key, { terminal_outcome: k as DefStage['terminal_outcome'] })} className={ui.field}>
                    <Label>{t('definitions.outcome')}</Label>
                    <Button>
                      <SelectValue />
                    </Button>
                    <Popover className={ui.popover}>
                      <ListBox className={ui.listBox}>
                        {OUTCOMES.map((o) => (
                          <ListBoxItem key={o} id={o} className={ui.option}>
                            {t('definitions.outcome_value', { outcome: o })}
                          </ListBoxItem>
                        ))}
                      </ListBox>
                    </Popover>
                  </Select>
                </div>
              </li>
            )
          })}
        </ol>
        {!fixedStages ? (
          <Button className={ui.button} onPress={() => setStages((all) => [...all.slice(0, -1), { key: `new-${++counter}`, name: '', order: 0, completion: 'manual', can_reject: false, terminal_outcome: 'none' }, ...all.slice(-1)])}>
            {t('pipelines.add_stage')}
          </Button>
        ) : null}
        {/* Oblast stavu je v DOM stále, aby čtečka oznámila nově přidané problémy. Role status na seznamu by mu vzala sémantiku seznamu. */}
        <div role="status">
          {issues.length ? (
            <ul className={styles.issues}>
              {issues.map((i) => (
                <li key={i}>{t('definitions.issue', { issue: i })}</li>
              ))}
            </ul>
          ) : null}
        </div>
        <div className={ui.actions}>
          <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={save.isPending || issues.length > 0}>
            {t('definitions.save')}
          </SubmitButton>
        </div>
      </Form>
    </section>
  )
}
