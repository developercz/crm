import { useSearchParams } from 'react-router'
import { Button, Cell, Column, Row, Tab, TabList, TabPanel, Table, TableBody, TableHeader, Tabs } from 'react-aria-components'
import type { ProcessInstance } from '../../api/types'
import { usePaged } from '../../api/hooks'
import { localized, useI18n, useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { QUEUE_PERMISSIONS } from './resolvers'
import { EmptyState } from '../../components/EmptyState'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { dueOf } from './due'
import ui from '../../components/ui.module.css'
import record from '../../components/record.module.css'

// Fronta role vyžaduje obě oprávnění práce z fronty, crm:processes:queue je citlivé (ADR-175).
const QUEUES = [
  { id: 'mine', permissions: ['crm:processes:read'] },
  { id: 'role', permissions: QUEUE_PERMISSIONS },
  { id: 'unassigned', permissions: ['crm:processes:manage'] },
] as const
type Queue = (typeof QUEUES)[number]['id']

// Ke zpracování (UX 7, ADR-115): moje úkoly, fronta mých rolí a podprocesy bez řešitele pro držitele crm:processes:manage.
export function WorkQueue() {
  const t = useT()
  const { can } = useSession()
  const [params, setParams] = useSearchParams()
  const visible = QUEUES.filter((q) => q.permissions.every((p) => can(p)))
  const queue: Queue = visible.some((q) => q.id === params.get('queue')) ? (params.get('queue') as Queue) : 'mine'
  return (
    <section aria-labelledby="work-title">
      <div className={ui.toolbar}>
        <h1 id="work-title">{t('nav.work')}</h1>
      </div>
      <Tabs selectedKey={queue} onSelectionChange={(k) => setParams(k === 'mine' ? {} : { queue: String(k) })} className={record.tabs}>
        <TabList aria-label={t('work.queues')} className={record.tabList}>
          {visible.map((q) => (
            <Tab key={q.id} id={q.id} className={record.tab}>
              {t('work.queue', { queue: q.id })}
            </Tab>
          ))}
        </TabList>
        {visible.map((q) => (
          <TabPanel key={q.id} id={q.id} className={record.panel}>
            <QueueTable queue={q.id} />
          </TabPanel>
        ))}
      </Tabs>
    </section>
  )
}

function QueueTable({ queue }: { queue: Queue }) {
  const t = useT()
  const i18n = useI18n()
  const list = usePaged<ProcessInstance>(['processes', 'queue'], '/v1/processes', { queue })
  if (list.isPending) return <Skeleton lines={4} label={t('common.loading')} />
  if (list.error) return <ProblemAlert error={list.error} />
  if (!list.items.length) return <EmptyState text={t('work.empty', { queue })} />
  return (
    <>
      {/* Tabulka se při úzkém displeji posouvá ve vlastním kontejneru, ne celá stránka (WCAG 1.4.10). */}
      <div className={ui.tableContainer}>
        <Table aria-label={t('work.queue', { queue })} className={ui.table}>
          <TableHeader>
            <Column isRowHeader>{t('work.field_type')}</Column>
            <Column>{t('work.field_record')}</Column>
            <Column>{t('work.field_stage')}</Column>
            <Column>{t('work.field_due')}</Column>
          </TableHeader>
          <TableBody items={list.items}>
            {(p) => {
              const due = dueOf(p.due_at)
              return (
                <Row id={p.id} href={`/processes/${p.id}`}>
                  <Cell>{t('processes.type', { type: p.type })}</Cell>
                  <Cell>{p.parent_name ?? t('common.anonymized')}</Cell>
                  <Cell>{localized(p.stage_name ?? '', p.stage_name_translations, i18n.locale)}</Cell>
                  <Cell>
                    {due === null ? '—' : due.overdue ? (
                      <>
                        <span aria-hidden="true">⚠ </span>
                        {t('work.overdue')}
                      </>
                    ) : (
                      due.hours < 24 ? t('work.remaining_hours', { hours: due.hours }) : t('work.remaining_days', { days: due.days })
                    )}
                  </Cell>
                </Row>
              )
            }}
          </TableBody>
        </Table>
      </div>
      {list.hasNextPage ? (
        <Button className={ui.button} onPress={() => void list.fetchNextPage()} isDisabled={list.isFetchingNextPage}>
          {t('common.load_more')}
        </Button>
      ) : null}
    </>
  )
}
