import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Cell, Column, Label, ListBox, ListBoxItem, Popover, Row, Select, SelectValue, Table, TableBody, TableHeader } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { usePaged, useUsers } from '../../api/hooks'
import type { ImportIssue, ImportObjectCounts, ImportRun } from '../../api/types'
import { useI18n, useT } from '../../i18n/I18n'
import { ProblemAlert } from '../../components/ProblemAlert'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { Skeleton } from '../../components/Skeleton'
import { EmptyState } from '../../components/EmptyState'
import { useImportSources } from './ImportPage'
import { IMPORT_OBJECTS, isActive, pollInterval, type ImportRunRequest } from './importRules'
import ui from '../../components/ui.module.css'
import styles from './Settings.module.css'

const COUNT_COLUMNS: (keyof ImportObjectCounts)[] = ['read', 'out_of_scope', 'created', 'existing', 'failed', 'locked', 'dedupe_candidates']

// Detail běhu importu (ADR-143): průběh s obnovou stavu, počty po druzích záznamů, problémy se stránkováním a filtrem
// závažnosti, zrušení běhu a spuštění ostrého běhu z dokončeného zkušebního se stejnou verzí mapování.
export function ImportRunPage() {
  const t = useT()
  const api = useApi()
  const queryClient = useQueryClient()
  const { id = '' } = useParams()
  // Běžící běh se dotazuje podle pollInterval. Po opuštění obrazovky React Query dotazování zastaví.
  const run = useQuery({
    queryKey: ['import-run', id],
    queryFn: () => api.get<ImportRun>(`/v1/import/runs/${id}`),
    refetchInterval: (q) => pollInterval(q.state.data, q.state.dataUpdateCount),
  })
  const status = run.data?.status
  // Po skončení běhu se obnoví historie běhů a verze mapování zdrojů.
  const wasActive = useRef(false)
  useEffect(() => {
    if (!status) return
    const active = status === 'queued' || status === 'running'
    if (wasActive.current && !active) {
      void queryClient.invalidateQueries({ queryKey: ['import-runs'] })
      void queryClient.invalidateQueries({ queryKey: ['import-sources'] })
    }
    wasActive.current = active
  }, [status, queryClient])
  return (
    <section aria-labelledby="import-run-title">
      <p>
        <Link to="/settings/import">{t('import.back')}</Link>
      </p>
      <h2 id="import-run-title">{run.data ? t('import.run_title', { mode: run.data.mode, source: t('import.source_name', { source: run.data.source }) }) : t('import.run')}</h2>
      {run.isPending ? <Skeleton lines={6} label={t('common.loading')} /> : run.error ? <ProblemAlert error={run.error} /> : <RunDetail run={run.data} refreshing={run.isFetching} onRefresh={() => void run.refetch()} />}
    </section>
  )
}

function RunDetail({ run, refreshing, onRefresh }: { run: ImportRun; refreshing: boolean; onRefresh(): void }) {
  const t = useT()
  const i18n = useI18n()
  const { nameOf } = useUsers()
  const active = isActive(run)
  const objects = i18n.list((run.scope.objects ?? IMPORT_OBJECTS).map((o) => t('import.object_value', { object: o })))
  return (
    <>
      <div className={styles.runStatus}>
        <p role="status">
          <span className={ui.badge}>{t('import.status_value', { status: run.status })}</span>
          {active ? <> {t('import.progress', { status: run.status })}</> : null}
          {active && run.current_object ? <> {t('import.current_object', { object: t('import.object_value', { object: run.current_object }) })}</> : null}
        </p>
        <div className={ui.rowActions}>
          {active ? (
            <Button className={ui.button} onPress={onRefresh} isDisabled={refreshing}>
              {t('import.refresh')}
            </Button>
          ) : null}
          {active ? <CancelRun run={run} onReload={onRefresh} /> : null}
        </div>
      </div>
      {run.status === 'stopped' ? (
        <div role="note" className={styles.notice}>
          <strong>{t('import.stopped_title')}</strong>
          <p>{t('import.stop_reason', { reason: run.stop_reason ?? 'other' })}</p>
          {run.mode === 'live' ? <p>{t('import.written_kept')}</p> : null}
        </div>
      ) : run.status === 'failed' ? (
        <div role="note" className={styles.notice}>
          <strong>{t('import.failed_title')}</strong>
          <p>{t('import.error_code', { code: run.error_code ?? 'internal' })}</p>
          {run.mode === 'live' ? <p>{t('import.written_kept')}</p> : null}
        </div>
      ) : run.status === 'cancelled' && run.mode === 'live' ? (
        <p role="note" className={styles.notice}>
          {t('import.written_kept')}
        </p>
      ) : null}
      {run.mode === 'dry_run' && run.status === 'completed' ? <LiveRun run={run} /> : null}

      <dl className={styles.summary}>
        <dt>{t('import.started_by')}</dt>
        <dd>{nameOf(run.created_by) || '—'}</dd>
        <dt>{t('import.created_at')}</dt>
        <dd>{i18n.dateTime(run.created_at)}</dd>
        <dt>{t('import.started_at')}</dt>
        <dd>{run.started_at ? i18n.dateTime(run.started_at) : '—'}</dd>
        <dt>{t('import.finished_at')}</dt>
        <dd>{run.finished_at ? i18n.dateTime(run.finished_at) : '—'}</dd>
        <dt>{t('import.mapping')}</dt>
        <dd>{t('import.mapping_version', { version: run.mapping_version })}</dd>
        <dt>{t('import.scope')}</dt>
        <dd>{run.scope.activities_since ? t('import.scope_value', { objects, since: i18n.date(run.scope.activities_since) }) : objects}</dd>
        <dt>{t('import.default_owner')}</dt>
        <dd>{run.default_owner_id ? nameOf(run.default_owner_id) : t('import.default_owner_none')}</dd>
        <dt>{t('import.phone_prefix')}</dt>
        <dd>{run.default_phone_prefix}</dd>
        <dt>{t('import.source_account')}</dt>
        <dd>{run.source_account_id ?? '—'}</dd>
        {run.dry_run_id ? (
          <>
            <dt>{t('import.from_dry_run')}</dt>
            <dd>
              <Link to={`/settings/import/runs/${run.dry_run_id}`}>{t('import.from_dry_run_link')}</Link>
            </dd>
          </>
        ) : null}
      </dl>

      <h3 id="import-counts-title">{t('import.counts')}</h3>
      {/* Tabulka bez ovládacích prvků se na úzké obrazovce posouvá, proto jde oblast zaměřit a posouvat klávesnicí (WCAG 2.1.1). */}
      <div className={ui.tableContainer} role="region" aria-labelledby="import-counts-title" tabIndex={0}>
        <table className={ui.table} aria-labelledby="import-counts-title">
          <thead>
            <tr>
              <th scope="col">{t('import.counts_object')}</th>
              {COUNT_COLUMNS.map((c) => (
                <th scope="col" key={c}>
                  {t('import.count', { column: c, mode: run.mode })}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {IMPORT_OBJECTS.map((o) => (
              <tr key={o}>
                <th scope="row">{t('import.object_value', { object: o })}</th>
                {COUNT_COLUMNS.map((c) => (
                  <td key={c}>{run.counts[o][c]}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {run.mode === 'dry_run' && run.status !== 'queued' ? <RuleViolations run={run} /> : null}
      {run.status !== 'queued' ? <Issues run={run} /> : null}
    </>
  )
}

// Přehled porušení validačních pravidel ve zkušebním běhu (ADR-204). Import pravidla nevynucuje a záznamy převede, přehled
// jen říká, kolik převedených záznamů bude potřebovat úpravu. Nese jen název pravidla a počet, žádné hodnoty záznamů.
function RuleViolations({ run }: { run: ImportRun }) {
  const t = useT()
  const i18n = useI18n()
  return (
    <>
      <h3 id="import-rules-title">{t('import.rule_violations')}</h3>
      <p className={ui.hint}>{t('import.rule_violations_hint')}</p>
      {!run.rule_violations.length ? (
        <p className={ui.hint}>{t(run.status === 'running' ? 'import.rule_violations_pending' : 'import.rule_violations_none')}</p>
      ) : (
        <div className={ui.tableContainer} role="region" aria-labelledby="import-rules-title" tabIndex={0}>
          <table className={ui.table} aria-labelledby="import-rules-title">
            <thead>
              <tr>
                <th scope="col">{t('import.rule_name')}</th>
                <th scope="col">{t('import.rule_entity')}</th>
                <th scope="col">{t('import.rule_count')}</th>
              </tr>
            </thead>
            <tbody>
              {run.rule_violations.map((v) => (
                <tr key={v.rule_id}>
                  <th scope="row">{v.name ?? t('import.rule_removed')}</th>
                  <td>{t('import.rule_entity_value', { entity: v.entity })}</td>
                  <td>{i18n.number(v.count)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p>
        <Link to="/settings/validation-rules">{t('import.rule_violations_link')}</Link>
      </p>
    </>
  )
}

const ALL = 'all'

function Issues({ run }: { run: ImportRun }) {
  const t = useT()
  const [severity, setSeverity] = useState(ALL)
  // Počet problémů je v klíči, takže se seznam během běhu obnoví, když přibudou.
  const issues = usePaged<ImportIssue & { id: number }>(['import-run-issues', run.id, run.issue_count], `/v1/import/runs/${run.id}/issues`, severity === ALL ? {} : { severity })
  // Problém nese klíč textu, který UI přeloží z balíčku textů (ADR-108). Neznámý klíč se ukáže tak, jak přišel.
  const text = (code: string) => t(code) || code
  return (
    <>
      <div className={ui.toolbar}>
        <h3 id="import-issues-title">{t('import.issues_title', { count: run.issue_count })}</h3>
        <Select selectedKey={severity} onSelectionChange={(k) => k !== null && setSeverity(String(k))} className={ui.field}>
          <Label>{t('import.severity_filter')}</Label>
          <Button>
            <SelectValue />
          </Button>
          <Popover className={ui.popover}>
            <ListBox className={ui.listBox}>
              <ListBoxItem id={ALL} className={ui.option}>
                {t('import.severity_all')}
              </ListBoxItem>
              <ListBoxItem id="error" className={ui.option}>
                {t('import.severity_value', { severity: 'error' })}
              </ListBoxItem>
              <ListBoxItem id="warning" className={ui.option}>
                {t('import.severity_value', { severity: 'warning' })}
              </ListBoxItem>
            </ListBox>
          </Popover>
        </Select>
      </div>
      <p className={ui.hint}>{t('import.issues_hint')}</p>
      {issues.isPending ? (
        <Skeleton label={t('common.loading')} />
      ) : issues.error ? (
        <ProblemAlert error={issues.error} />
      ) : !issues.items.length ? (
        <EmptyState text={t('import.issues_empty')} />
      ) : (
        <>
          <div className={ui.tableContainer}>
            <Table aria-labelledby="import-issues-title" className={ui.table}>
              <TableHeader>
                <Column isRowHeader>{t('import.issue_text')}</Column>
                <Column>{t('import.severity_filter')}</Column>
                <Column>{t('import.issue_object')}</Column>
                <Column>{t('import.issue_source_id')}</Column>
                <Column>{t('import.issue_field')}</Column>
              </TableHeader>
              <TableBody items={issues.items} dependencies={[t]}>
                {(i) => (
                  <Row id={i.id}>
                    <Cell>{text(i.code)}</Cell>
                    <Cell>{t('import.severity_value', { severity: i.severity })}</Cell>
                    <Cell>{t('import.object_value', { object: i.object })}</Cell>
                    <Cell>{i.source_id ?? '—'}</Cell>
                    <Cell>{i.field ?? '—'}</Cell>
                  </Row>
                )}
              </TableBody>
            </Table>
          </div>
          {issues.hasNextPage ? (
            <Button className={ui.button} onPress={() => void issues.fetchNextPage()} isDisabled={issues.isFetchingNextPage}>
              {t('common.load_more')}
            </Button>
          ) : null}
        </>
      )}
    </>
  )
}

// Zrušení čekajícího nebo běžícího běhu s If-Match podle poslední známé verze. Konflikt 412 nabídne načtení znovu.
function CancelRun({ run, onReload }: { run: ImportRun; onReload(): void }) {
  const t = useT()
  const api = useApi()
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const key = useRef(crypto.randomUUID())
  const cancel = useMutation({
    mutationFn: () => api.post<ImportRun>(`/v1/import/runs/${run.id}/cancel`, {}, { idempotencyKey: key.current, ifMatch: run.version }),
    onSuccess: async (result) => {
      key.current = crypto.randomUUID()
      queryClient.setQueryData(['import-run', run.id], result)
      setOpen(false)
      await queryClient.invalidateQueries({ queryKey: ['import-runs'] })
    },
  })
  return (
    <>
      <Button className={ui.button} onPress={() => setOpen(true)}>
        {t('import.cancel')}
      </Button>
      <ConfirmDialog
        isOpen={open}
        onOpenChange={(o) => {
          setOpen(o)
          if (!o) cancel.reset()
        }}
        title={t('import.cancel_title')}
        text={t('import.cancel_text')}
        action={t('import.cancel')}
        pending={cancel.isPending}
        error={cancel.error}
        onConfirm={() => cancel.mutate()}
        onReload={() => {
          cancel.reset()
          onReload()
        }}
      />
    </>
  )
}

// Ostrý běh jen z dokončeného zkušebního běhu se stejnou verzí mapování (ADR-143) a jen jeden (ADR-160). Převezme rozsah,
// výchozího vlastníka a předvolbu zkušebního běhu, proto je neposílá. Když už ostrý běh vznikl, nabídne se odkaz na něj.
function LiveRun({ run }: { run: ImportRun }) {
  const t = useT()
  const api = useApi()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const sources = useImportSources()
  const [open, setOpen] = useState(false)
  const key = useRef(crypto.randomUUID())
  const start = useMutation({
    mutationFn: () => api.post<ImportRun>('/v1/import/runs', { source: run.source, mode: 'live', dry_run_id: run.id } satisfies ImportRunRequest, { idempotencyKey: key.current }),
    onSuccess: async (live) => {
      key.current = crypto.randomUUID()
      queryClient.setQueryData(['import-run', live.id], live)
      setOpen(false)
      await queryClient.invalidateQueries({ queryKey: ['import-runs'] })
      await queryClient.invalidateQueries({ queryKey: ['import-run', run.id] })
      await navigate(`/settings/import/runs/${live.id}`)
    },
  })
  const source = sources.data?.items.find((s) => s.source === run.source)
  if (run.live_run_id) {
    return (
      <p role="note" className={styles.notice}>
        {t('import.live_exists')} <Link to={`/settings/import/runs/${run.live_run_id}`}>{t('import.live_exists_link')}</Link>
      </p>
    )
  }
  if (sources.error) return <ProblemAlert error={sources.error} />
  if (!source) return null
  if (source.mapping_version !== run.mapping_version) {
    return (
      <p role="note" className={styles.notice}>
        {t('import.live_mapping_changed', { now: source.mapping_version, run: run.mapping_version })}
      </p>
    )
  }
  return (
    <div className={styles.liveRun}>
      <p className={ui.hint}>{t('import.live_hint')}</p>
      <Button className={`${ui.button} ${ui.primary}`} onPress={() => setOpen(true)}>
        {t('import.live')}
      </Button>
      <ConfirmDialog
        isOpen={open}
        onOpenChange={(o) => {
          setOpen(o)
          if (!o) start.reset()
        }}
        title={t('import.live_title')}
        text={t('import.live_text', { version: run.mapping_version, count: run.issue_count })}
        action={t('import.live')}
        pending={start.isPending}
        error={start.error}
        onConfirm={() => start.mutate()}
      />
    </div>
  )
}
