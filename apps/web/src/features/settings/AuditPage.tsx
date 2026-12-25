import { useState } from 'react'
import { useSearchParams } from 'react-router'
import { Button, Cell, Column, Form, Input, Label, ListBox, ListBoxItem, Popover, Row, Select, SelectValue, Table, TableBody, TableHeader, TextField } from 'react-aria-components'
import type { Query } from '../../api/client'
import type { AuditEvent } from '../../api/types'
import { usePaged, useUsers } from '../../api/hooks'
import { useI18n, useT } from '../../i18n/I18n'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { EmptyState } from '../../components/EmptyState'
import ui from '../../components/ui.module.css'
import { SubmitButton } from '../../components/SubmitButton'

const ANYONE = 'anyone'

// Filtry, které může předvyplnit odkaz, například upozornění na nového držitele citlivého oprávnění (ADR-165).
const URL_FILTERS = ['entity_type', 'entity_id', 'action'] as const

// Audit (crm:audit:read, citlivé oprávnění). Záznamy nesou jen názvy změněných polí, ne hodnoty. Každé čtení auditu
// se samo zapíše do auditu. Filtry jdou na API, nefiltruje se v prohlížeči.
export function AuditPage() {
  const [params] = useSearchParams()
  const initial = Object.fromEntries(URL_FILTERS.map((k) => [k, params.get(k) || undefined])) as Query
  // Jiný odkaz na téže stránce založí formulář znovu s jeho filtry.
  return <AuditView key={params.toString()} initial={initial} />
}

function AuditView({ initial }: { initial: Query }) {
  const t = useT()
  const i18n = useI18n()
  const { users } = useUsers()
  const [filter, setFilter] = useState<Query>(initial)
  const [actor, setActor] = useState(ANYONE)
  const [outcome, setOutcome] = useState(ANYONE)
  return (
    <section aria-labelledby="audit-title">
      <h2 id="audit-title">{t('settings.audit')}</h2>
      <p className={ui.hint}>{t('audit.intro')}</p>
      <Form
        onSubmit={(e) => {
          e.preventDefault()
          const data = new FormData(e.currentTarget)
          const v = (k: string) => String(data.get(k) ?? '').trim()
          const day = (k: string, end: boolean) => (v(k) ? i18n.instant(`${v(k)}T${end ? '23:59:59' : '00:00:00'}`) : undefined)
          setFilter({
            entity_type: v('entity_type') || undefined,
            entity_id: v('entity_id') || undefined,
            action: v('action') || undefined,
            actor_id: actor === ANYONE ? undefined : actor,
            outcome: outcome === ANYONE ? undefined : outcome,
            from: day('from', false),
            to: day('to', true),
          })
        }}
      >
        <div className={ui.toolbar}>
          <TextField name="entity_type" className={ui.field} defaultValue={String(initial.entity_type ?? '')}>
            <Label>{t('audit.entity_type')}</Label>
            <Input />
          </TextField>
          <TextField name="entity_id" className={ui.field} defaultValue={String(initial.entity_id ?? '')}>
            <Label>{t('audit.entity_id')}</Label>
            <Input />
          </TextField>
          <TextField name="action" className={ui.field} defaultValue={String(initial.action ?? '')}>
            <Label>{t('audit.action')}</Label>
            <Input />
          </TextField>
          <Select selectedKey={actor} onSelectionChange={(k) => setActor(String(k))} className={ui.field}>
            <Label>{t('audit.actor')}</Label>
            <Button>
              <SelectValue />
            </Button>
            <Popover className={ui.popover}>
              <ListBox className={ui.listBox}>
                <ListBoxItem id={ANYONE} className={ui.option}>
                  {t('audit.anyone')}
                </ListBoxItem>
                {users.map((u) => (
                  <ListBoxItem key={u.id} id={u.id} className={ui.option}>
                    {u.display_name}
                  </ListBoxItem>
                ))}
              </ListBox>
            </Popover>
          </Select>
          <Select selectedKey={outcome} onSelectionChange={(k) => setOutcome(String(k))} className={ui.field}>
            <Label>{t('audit.outcome_filter')}</Label>
            <Button>
              <SelectValue />
            </Button>
            <Popover className={ui.popover}>
              <ListBox className={ui.listBox}>
                {[ANYONE, 'success', 'denied', 'failed'].map((o) => (
                  <ListBoxItem key={o} id={o} className={ui.option}>
                    {t(`audit.outcome_${o === ANYONE ? 'any' : o}`)}
                  </ListBoxItem>
                ))}
              </ListBox>
            </Popover>
          </Select>
          <TextField name="from" type="date" className={ui.field}>
            <Label>{t('audit.from')}</Label>
            <Input />
          </TextField>
          <TextField name="to" type="date" className={ui.field}>
            <Label>{t('audit.to')}</Label>
            <Input />
          </TextField>
        </div>
        <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`}>
          {t('audit.search')}
        </SubmitButton>
      </Form>
      <AuditTable query={filter} />
    </section>
  )
}

function AuditTable({ query }: { query: Query }) {
  const t = useT()
  const i18n = useI18n()
  const { nameOf, users } = useUsers()
  const list = usePaged<AuditEvent>(['audit'], '/v1/audit', query)
  if (list.isPending) return <Skeleton lines={6} label={t('common.loading')} />
  if (list.error) return <ProblemAlert error={list.error} />
  if (!list.items.length) return <EmptyState text={t('audit.empty')} />
  return (
    <>
      <div className={ui.tableContainer}>
        <Table aria-label={t('settings.audit')} className={ui.table}>
          <TableHeader>
            <Column isRowHeader>{t('deals.history_when')}</Column>
            <Column>{t('audit.actor')}</Column>
            <Column>{t('audit.action')}</Column>
            <Column>{t('audit.entity')}</Column>
            <Column>{t('audit.fields')}</Column>
            <Column>{t('audit.reason')}</Column>
          </TableHeader>
          <TableBody items={list.items} dependencies={[users]}>
            {(e) => (
              <Row id={e.id}>
                <Cell>{i18n.dateTime(e.occurred_at)}</Cell>
                <Cell>{e.actor_id ? nameOf(e.actor_id) : t('audit.actor_type', { type: e.actor_type })}</Cell>
                <Cell>
                  <code>{e.action}</code>
                  {e.outcome && e.outcome !== 'success' ? ` · ${t('audit.outcome', { outcome: e.outcome })}` : ''}
                </Cell>
                <Cell>
                  {e.entity_type}
                  {e.entity_id ? (
                    <>
                      {' '}
                      <code>{e.entity_id}</code>
                    </>
                  ) : null}
                </Cell>
                <Cell>{i18n.list(e.changed_fields ?? [], 'unit') || '—'}</Cell>
                <Cell>{e.reason ?? '—'}</Cell>
              </Row>
            )}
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
