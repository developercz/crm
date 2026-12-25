import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router'
import { Button, Cell, Column, Row, Table, TableBody, TableHeader } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { usePaged } from '../../api/hooks'
import type { ImportRun, ImportSource } from '../../api/types'
import { useI18n, useT } from '../../i18n/I18n'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { EmptyState } from '../../components/EmptyState'
import ui from '../../components/ui.module.css'

// Zdroje importu bez tajemství. Seznam řídí API, obrazovky nejsou psané pro jeden zdroj (ADR-143).
export function useImportSources() {
  const api = useApi()
  return useQuery({ queryKey: ['import-sources'], queryFn: () => api.get<{ items: ImportSource[] }>('/v1/import/sources') })
}

export const sourceState = (s: ImportSource) => (!s.enabled ? 'disabled' : !s.configured ? 'unconfigured' : 'ready')

// Import dat (ADR-143, ADR-146): zdroje s jejich stavem a verzí mapování a historie běhů od nejnovějšího.
export function ImportPage() {
  const t = useT()
  const sources = useImportSources()
  const sourceName = (source: string) => t('import.source_name', { source })
  return (
    <section aria-labelledby="import-title">
      <h2 id="import-title">{t('settings.import')}</h2>
      <p className={ui.hint}>{t('import.intro')}</p>
      <h3 id="import-sources-title">{t('import.sources')}</h3>
      {sources.isPending ? (
        <Skeleton label={t('common.loading')} />
      ) : sources.error ? (
        <ProblemAlert error={sources.error} />
      ) : !sources.data.items.length ? (
        <EmptyState text={t('import.sources_empty')} />
      ) : (
        <div className={ui.tableContainer}>
          <Table aria-labelledby="import-sources-title" className={ui.table}>
            <TableHeader>
              <Column isRowHeader>{t('import.source')}</Column>
              <Column>{t('common.status')}</Column>
              <Column>{t('import.mapping')}</Column>
              <Column>{t('attachments.field_actions')}</Column>
            </TableHeader>
            <TableBody items={sources.data.items.map((s) => ({ ...s, id: s.source }))} dependencies={[t]}>
              {(s) => (
                <Row id={s.id}>
                  <Cell>{sourceName(s.source)}</Cell>
                  <Cell>{t('import.source_state', { state: sourceState(s) })}</Cell>
                  <Cell>{t('import.mapping_version', { version: s.mapping_version })}</Cell>
                  <Cell>
                    <Link className={ui.button} to={`/settings/import/sources/${s.source}`} aria-label={t('import.open_source_named', { source: sourceName(s.source) })}>
                      {t('import.open_source')}
                    </Link>
                  </Cell>
                </Row>
              )}
            </TableBody>
          </Table>
        </div>
      )}
      <ImportRuns />
    </section>
  )
}

function ImportRuns() {
  const t = useT()
  const i18n = useI18n()
  const runs = usePaged<ImportRun>(['import-runs'], '/v1/import/runs')
  return (
    <>
      <h3 id="import-runs-title">{t('import.runs')}</h3>
      {runs.isPending ? (
        <Skeleton label={t('common.loading')} />
      ) : runs.error ? (
        <ProblemAlert error={runs.error} />
      ) : !runs.items.length ? (
        <EmptyState text={t('import.runs_empty')} />
      ) : (
        <>
          <div className={ui.tableContainer}>
            <Table aria-labelledby="import-runs-title" className={ui.table}>
              <TableHeader>
                <Column isRowHeader>{t('import.created_at')}</Column>
                <Column>{t('import.source')}</Column>
                <Column>{t('import.mode')}</Column>
                <Column>{t('common.status')}</Column>
                <Column>{t('import.issues')}</Column>
                <Column>{t('attachments.field_actions')}</Column>
              </TableHeader>
              <TableBody items={runs.items} dependencies={[t]}>
                {(r) => (
                  <Row id={r.id}>
                    <Cell>{i18n.dateTime(r.created_at)}</Cell>
                    <Cell>{t('import.source_name', { source: r.source })}</Cell>
                    <Cell>{t('import.mode_value', { mode: r.mode })}</Cell>
                    <Cell>{t('import.status_value', { status: r.status })}</Cell>
                    <Cell>{i18n.number(r.issue_count)}</Cell>
                    <Cell>
                      <Link className={ui.button} to={`/settings/import/runs/${r.id}`} aria-label={t('import.run_detail_named', { mode: r.mode, date: i18n.dateTime(r.created_at) })}>
                        {t('import.run_detail')}
                      </Link>
                    </Cell>
                  </Row>
                )}
              </TableBody>
            </Table>
          </div>
          {runs.hasNextPage ? (
            <Button className={ui.button} onPress={() => void runs.fetchNextPage()} isDisabled={runs.isFetchingNextPage}>
              {t('common.load_more')}
            </Button>
          ) : null}
        </>
      )}
    </>
  )
}
