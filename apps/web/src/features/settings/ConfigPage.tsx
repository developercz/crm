import { useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Checkbox, FieldError, FileTrigger, Form, Label, Switch, TextArea, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import { useUsers } from '../../api/hooks'
import type { ApprovalDecision, ConfigDiffItem, ConfigImport, ConfigImportSummary, ConfigPackage } from '../../api/types'
import { useI18n, useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { ProblemAlert } from '../../components/ProblemAlert'
import { ConflictAlert } from '../../components/ConflictAlert'
import { Skeleton } from '../../components/Skeleton'
import { EmptyState } from '../../components/EmptyState'
import { SubmitButton } from '../../components/SubmitButton'
import { saveBlob } from '../reports/sharing'
import { conflictRef, isOverwritable, overwriteAll, packageError, visibleItems } from './configRules'
import ui from '../../components/ui.module.css'
import styles from './Settings.module.css'

// Konfigurace mezi prostředími (ADR-211, ADR-212): stažení balíčku, nahrání balíčku s náhledem rozdílů, aplikace se
// schválením druhou osobou a historie importů. Přímá síťová cesta mezi prostředími není, balíček přenáší člověk.
export function ConfigPage() {
  const t = useT()
  const session = useSession()
  const canExport = session.can('crm:settings:config_export')
  const canImport = session.can('crm:settings:config_import')
  return (
    <section aria-labelledby="config-title">
      <h2 id="config-title">{t('settings.config')}</h2>
      <p className={ui.hint}>{t('config.intro')}</p>
      {canExport ? <ExportPanel /> : null}
      {canImport ? <UploadPanel /> : null}
      <History />
    </section>
  )
}

function ExportPanel() {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const exp = useMutation({
    mutationFn: () => api.get<ConfigPackage>('/v1/settings/config/export'),
    onSuccess: (pkg) => {
      // Název souboru podle dne exportu z API, bez formátování v prohlížeči.
      saveBlob(new Blob([JSON.stringify(pkg, null, 2)], { type: 'application/json' }), `crm-konfigurace-${pkg.exported_at.slice(0, 10)}.json`)
    },
  })
  const skippedKinds = [...new Set((exp.data?.skipped ?? []).map((s) => s.kind))]
  return (
    <div className={styles.block}>
      <h3 id="config-export-title">{t('config.export_title')}</h3>
      <p className={ui.hint}>{t('config.export_hint')}</p>
      <ProblemAlert error={exp.error} />
      <Button className={`${ui.button} ${ui.primary}`} isDisabled={exp.isPending} onPress={() => exp.mutate()}>
        {exp.isPending ? t('config.exporting') : t('config.export')}
      </Button>
      <div role="status">
        {exp.data ? (
          <p>
            {t('config.exported', { count: exp.data.items.length })}
            {skippedKinds.length ? ` ${t('config.exported_skipped', { count: exp.data.skipped.length, kinds: i18n.list(skippedKinds.map((k) => t('config.kind', { kind: k }))) })}` : ''}
          </p>
        ) : null}
      </div>
    </div>
  )
}

function UploadPanel() {
  const t = useT()
  const api = useApi()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const key = useRef(crypto.randomUUID())
  const [localError, setLocalError] = useState<string | null>(null)
  const upload = useMutation({
    mutationFn: (input: { package: unknown; file_name: string }) => api.post<ConfigImport>('/v1/settings/config/imports', input, { idempotencyKey: key.current }),
    onSuccess: async (imp) => {
      key.current = crypto.randomUUID()
      await queryClient.invalidateQueries({ queryKey: ['config-imports'] })
      void navigate(`/settings/config/imports/${imp.id}`)
    },
  })
  const pick = async (files: FileList | null) => {
    const file = files?.[0]
    if (!file) return
    setLocalError(null)
    upload.reset()
    const parsed = packageError(await file.text())
    if ('error' in parsed) {
      setLocalError(t(parsed.error))
      return
    }
    upload.mutate({ package: parsed.value, file_name: file.name.slice(0, 200) })
  }
  return (
    <div className={styles.block}>
      <h3 id="config-upload-title">{t('config.upload_title')}</h3>
      <p className={ui.hint}>{t('config.upload_hint')}</p>
      {localError ? (
        <p role="alert" className={ui.alert}>
          {localError}
        </p>
      ) : (
        <ProblemAlert error={upload.error} listErrors />
      )}
      <FileTrigger acceptedFileTypes={['application/json', '.json']} onSelect={(f) => void pick(f)}>
        <Button className={ui.button} isDisabled={upload.isPending}>
          {upload.isPending ? t('config.uploading') : t('config.upload')}
        </Button>
      </FileTrigger>
    </div>
  )
}

function History() {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const { nameOf } = useUsers()
  const list = useQuery({ queryKey: ['config-imports'], queryFn: () => api.get<{ items: ConfigImportSummary[] }>('/v1/settings/config/imports', { limit: 50 }) })
  return (
    <div className={styles.block}>
      <h3 id="config-history-title">{t('config.history_title')}</h3>
      {list.isPending ? (
        <Skeleton lines={3} label={t('common.loading')} />
      ) : list.error ? (
        <ProblemAlert error={list.error} />
      ) : !list.data.items.length ? (
        <EmptyState text={t('config.history_empty')} />
      ) : (
        <div className={ui.tableContainer} role="region" aria-label={t('config.history_title')} tabIndex={0}>
          <table className={ui.table}>
            <caption className="visually-hidden">{t('config.history_title')}</caption>
            <thead>
              <tr>
                <th scope="col">{t('config.col_created')}</th>
                <th scope="col">{t('config.col_status')}</th>
                <th scope="col">{t('config.col_source')}</th>
                <th scope="col">{t('config.col_summary')}</th>
                <th scope="col">{t('config.col_detail')}</th>
              </tr>
            </thead>
            <tbody>
              {list.data.items.map((r) => (
                <tr key={r.id}>
                  <td>
                    {i18n.dateTime(r.created_at)}
                    <br />
                    <span className={ui.hint}>{nameOf(r.created_by)}</span>
                  </td>
                  <td>{t('config.status', { status: r.status })}</td>
                  <td>
                    {r.file_name ?? '—'}
                    {r.source_environment ? <span className={ui.hint}> {t('config.source_env', { env: r.source_environment })}</span> : null}
                  </td>
                  <td>{t('config.summary', { add: r.summary.add, change: r.summary.change, archive: r.summary.archive, conflict: r.summary.conflict })}</td>
                  <td>
                    <Link to={`/settings/config/imports/${r.id}`} aria-label={t('config.open_named', { date: i18n.dateTime(r.created_at) })}>
                      {t('config.open')}
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

// Náhled rozdílů importu po položkách s detailem změn, výběr konfliktů k přepsání, aplikace a schválení.
export function ConfigImportPage() {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const { id = '' } = useParams()
  const { nameOf } = useUsers()
  const imp = useQuery({ queryKey: ['config-import', id], queryFn: () => api.get<ConfigImport>(`/v1/settings/config/imports/${id}`) })
  const [onlyChanges, setOnlyChanges] = useState(true)
  const [overwrite, setOverwrite] = useState<Set<string>>(new Set())
  if (imp.isPending) return <Skeleton lines={8} label={t('common.loading')} />
  if (imp.error) return <ProblemAlert error={imp.error} />
  const d = imp.data
  const items = visibleItems(d.items, onlyChanges)
  const overwritable = d.items.filter(isOverwritable)
  return (
    <section aria-labelledby="config-import-title">
      <p>
        <Link to="/settings/config">{t('config.back')}</Link>
      </p>
      <h2 id="config-import-title">{t('config.import_title')}</h2>
      <dl className={styles.summary}>
        <dt>{t('config.col_status')}</dt>
        <dd>{t('config.status', { status: d.status })}</dd>
        <dt>{t('config.col_source')}</dt>
        <dd>
          {d.file_name ?? '—'}
          {d.source_environment ? ` ${t('config.source_env', { env: d.source_environment })}` : ''}
        </dd>
        <dt>{t('config.contract_version')}</dt>
        <dd>{d.contract_version}</dd>
        <dt>{t('config.col_created')}</dt>
        <dd>
          {i18n.dateTime(d.created_at)} · {nameOf(d.created_by)}
        </dd>
        <dt>{t('config.col_summary')}</dt>
        <dd>{t('config.summary_full', { add: d.summary.add, change: d.summary.change, archive: d.summary.archive, unchanged: d.summary.unchanged, conflict: d.summary.conflict })}</dd>
        {d.applied_at ? (
          <>
            <dt>{t('config.applied')}</dt>
            <dd>
              {i18n.dateTime(d.applied_at)} · {nameOf(d.applied_by ?? '')}
            </dd>
          </>
        ) : null}
      </dl>
      {d.skipped?.length ? <p className={ui.hint}>{t('config.skipped', { count: d.skipped.length, kinds: i18n.list([...new Set(d.skipped.map((s) => t('config.kind', { kind: s.kind })))]) })}</p> : null}
      <Switch className={ui.switch} isSelected={onlyChanges} onChange={setOnlyChanges}>
        <span className={ui.switchTrack} aria-hidden="true" />
        {t('config.only_changes')}
      </Switch>
      {d.status === 'previewed' && overwritable.length ? (
        <div className={ui.rowActions}>
          <Button className={ui.button} onPress={() => setOverwrite(overwriteAll(d.items, overwrite.size < overwritable.length))}>
            {overwrite.size < overwritable.length ? t('config.overwrite_all') : t('config.overwrite_none')}
          </Button>
        </div>
      ) : null}
      {items.length ? (
        <ul className={styles.configItems} aria-label={t('config.items')}>
          {items.map((item) => (
            <DiffRow
              key={conflictRef(item)}
              item={item}
              selectable={d.status === 'previewed' && isOverwritable(item)}
              selected={overwrite.has(conflictRef(item))}
              onSelect={(v) =>
                setOverwrite((s) => {
                  const next = new Set(s)
                  if (v) next.add(conflictRef(item))
                  else next.delete(conflictRef(item))
                  return next
                })
              }
            />
          ))}
        </ul>
      ) : (
        <EmptyState text={t('config.no_changes')} />
      )}
      {d.status === 'previewed' ? <ApplyForm imp={d} overwrite={overwrite} /> : null}
      {d.status === 'pending_approval' ? <Approval imp={d} /> : null}
    </section>
  )
}

function DiffRow({ item, selectable, selected, onSelect }: { item: ConfigDiffItem; selectable: boolean; selected: boolean; onSelect(v: boolean): void }) {
  const t = useT()
  const i18n = useI18n()
  const [open, setOpen] = useState(false)
  const detailId = `config-detail-${conflictRef(item).replace(/[^a-zA-Z0-9]/g, '-')}`
  return (
    <li className={styles.configItem} data-action={item.action}>
      <div className={styles.configItemHead}>
        <span className={ui.badge}>{t('config.action', { action: item.action })}</span>
        <span>
          <strong>{item.label}</strong> <span className={ui.hint}>{t('config.kind', { kind: item.kind })}</span>
        </span>
        <span className={ui.hint}>{t('config.reason', { reason: item.reason })}</span>
      </div>
      {item.sensitive.length ? <p className={styles.sensitive}>{t('config.sensitive', { list: i18n.list(item.sensitive) })}</p> : null}
      {item.incompatible.length ? <p className={ui.hint}>{t('config.incompatible', { list: i18n.list(item.incompatible.map((c) => t('config.incompatible_code', { code: c }))) })}</p> : null}
      {item.errors.length ? (
        <ul className={styles.issues}>
          {item.errors.map((e, i) => (
            <li key={i}>
              <code>{e.field}</code> {e.message}
            </li>
          ))}
        </ul>
      ) : null}
      {selectable ? (
        <Checkbox className={ui.checkbox} isSelected={selected} onChange={onSelect}>
          {t('config.overwrite_item', { action: t('config.action', { action: item.proposed ?? 'change' }), label: item.label })}
        </Checkbox>
      ) : null}
      {item.changes.length ? (
        <>
          <Button className={ui.button} aria-expanded={open} aria-controls={detailId} aria-label={t(open ? 'config.hide_changes_named' : 'config.show_changes_named', { count: item.changes.length, label: item.label })} onPress={() => setOpen((v) => !v)}>
            {open ? t('config.hide_changes') : t('config.show_changes', { count: item.changes.length })}
          </Button>
          {open ? (
            <div id={detailId} className={ui.tableContainer} role="region" aria-label={t('config.changes_of', { label: item.label })} tabIndex={0}>
              <table className={ui.table}>
                <caption className="visually-hidden">{t('config.changes_of', { label: item.label })}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t('config.col_path')}</th>
                    <th scope="col">{t('config.col_before')}</th>
                    <th scope="col">{t('config.col_after')}</th>
                  </tr>
                </thead>
                <tbody>
                  {item.changes.map((c) => (
                    <tr key={c.path}>
                      <th scope="row">
                        <code>{c.path}</code>
                      </th>
                      <td>
                        <code className={styles.configValue}>{JSON.stringify(c.before)}</code>
                      </td>
                      <td>
                        <code className={styles.configValue}>{JSON.stringify(c.after)}</code>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </>
      ) : null}
    </li>
  )
}

function ApplyForm({ imp, overwrite }: { imp: ConfigImport; overwrite: Set<string> }) {
  const t = useT()
  const api = useApi()
  const session = useSession()
  const queryClient = useQueryClient()
  const key = useRef(crypto.randomUUID())
  const apply = useMutation({
    mutationFn: (reason: string) => api.post<ConfigImport>(`/v1/settings/config/imports/${imp.id}/apply`, { reason, overwrite: [...overwrite] }, { idempotencyKey: key.current, ifMatch: imp.version }),
    onSuccess: async () => {
      key.current = crypto.randomUUID()
      await queryClient.invalidateQueries({ queryKey: ['config-import', imp.id] })
      await queryClient.invalidateQueries({ queryKey: ['config-imports'] })
    },
  })
  if (!session.can('crm:settings:config_import')) return null
  const blocking = imp.items.filter((i) => i.action === 'conflict' && !(isOverwritable(i) && overwrite.has(conflictRef(i)))).length
  const conflict = apply.error instanceof ApiError && apply.error.status === 412
  return (
    <Form
      className={styles.pending}
      validationErrors={apply.error instanceof ApiError && apply.error.status === 422 ? apply.error.fieldErrors() : {}}
      onSubmit={(e) => {
        e.preventDefault()
        apply.mutate(String(new FormData(e.currentTarget).get('reason')).trim())
      }}
    >
      <h3>{t('config.apply_title')}</h3>
      {conflict ? <ConflictAlert onReload={() => void queryClient.invalidateQueries({ queryKey: ['config-import', imp.id] })} /> : <ProblemAlert error={apply.error} listErrors />}
      {imp.requires_approval ? <p className={ui.hint}>{t('config.needs_approval')}</p> : null}
      <p role="status" className={ui.hint}>
        {blocking ? t('config.blocking', { count: blocking }) : t('config.ready')}
      </p>
      <TextField name="reason" isRequired maxLength={500} className={ui.field}>
        <Label>{t('settings.reason')}</Label>
        <TextArea rows={2} />
        <FieldError className={ui.fieldError} />
      </TextField>
      <div className={ui.actions}>
        <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={apply.isPending || blocking > 0}>
          {t('config.apply')}
        </SubmitButton>
      </div>
    </Form>
  )
}

// Čekající import schvaluje jiný správce než žadatel, žadatel ho může stáhnout (ADR-78, ADR-212).
function Approval({ imp }: { imp: ConfigImport }) {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const session = useSession()
  const { nameOf } = useUsers()
  const queryClient = useQueryClient()
  const key = useRef(crypto.randomUUID())
  const [rejecting, setRejecting] = useState(false)
  const act = useMutation({
    mutationFn: (a: { path: 'decision'; body: ApprovalDecision } | { path: 'withdraw'; body: { reason: string } }) =>
      api.post<ConfigImport>(`/v1/settings/config/imports/${imp.id}/${a.path}`, a.body, { idempotencyKey: key.current, ifMatch: imp.version }),
    onSuccess: async () => {
      key.current = crypto.randomUUID()
      await queryClient.invalidateQueries({ queryKey: ['config-import', imp.id] })
      await queryClient.invalidateQueries({ queryKey: ['config-imports'] })
    },
  })
  const mine = imp.requested_by === session.user.id
  return (
    <article className={styles.pending} aria-labelledby="config-approval-title">
      <h3 id="config-approval-title">{t('config.approval_title')}</h3>
      <p>
        {t('config.requested_by', { name: nameOf(imp.requested_by ?? ''), date: i18n.dateTime(imp.requested_at ?? imp.created_at) })}
        {imp.reason ? ` · ${imp.reason}` : ''}
      </p>
      <p className={ui.hint}>{t('config.approval_reasons', { list: i18n.list((imp.approval_reasons ?? []).map((r) => t('config.approval_reason', { reason: r }))) })}</p>
      {imp.expires_at ? <p className={ui.hint}>{t('config.expires', { date: i18n.dateTime(imp.expires_at) })}</p> : null}
      <ProblemAlert error={act.error} />
      {mine ? (
        <Form
          onSubmit={(e) => {
            e.preventDefault()
            act.mutate({ path: 'withdraw', body: { reason: String(new FormData(e.currentTarget).get('reason')).trim() } })
          }}
        >
          <p className={ui.hint}>{t('config.own_request')}</p>
          <TextField name="reason" isRequired maxLength={500} className={ui.field}>
            <Label>{t('roles.withdraw_reason')}</Label>
            <TextArea rows={1} />
          </TextField>
          <SubmitButton type="submit" className={ui.button} isDisabled={act.isPending}>
            {t('roles.withdraw')}
          </SubmitButton>
        </Form>
      ) : !session.can('crm:settings:admin') ? (
        <p className={ui.hint}>{t('config.approver_needed')}</p>
      ) : rejecting ? (
        <Form
          onSubmit={(e) => {
            e.preventDefault()
            act.mutate({ path: 'decision', body: { decision: 'reject', comment: String(new FormData(e.currentTarget).get('comment')).trim() } })
          }}
        >
          <TextField name="comment" isRequired maxLength={2000} className={ui.field} autoFocus>
            <Label>{t('processes.field_comment')}</Label>
            <TextArea rows={2} />
          </TextField>
          <div className={ui.rowActions}>
            <Button className={ui.button} onPress={() => setRejecting(false)}>
              {t('common.cancel')}
            </Button>
            <SubmitButton type="submit" className={ui.button} isDisabled={act.isPending}>
              {t('processes.deny')}
            </SubmitButton>
          </div>
        </Form>
      ) : (
        <div className={ui.rowActions}>
          <Button className={`${ui.button} ${ui.primary}`} isDisabled={act.isPending} onPress={() => act.mutate({ path: 'decision', body: { decision: 'approve' } })}>
            {t('config.approve')}
          </Button>
          <Button className={ui.button} onPress={() => setRejecting(true)}>
            {t('processes.deny')}
          </Button>
        </div>
      )}
    </article>
  )
}
