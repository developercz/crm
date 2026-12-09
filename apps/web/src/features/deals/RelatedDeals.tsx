import { Button, Cell, Column, Row, Table, TableBody, TableHeader } from 'react-aria-components'
import type { Query } from '../../api/client'
import type { Deal } from '../../api/types'
import { usePaged } from '../../api/hooks'
import { useI18n, useT } from '../../i18n/I18n'
import { EmptyState } from '../../components/EmptyState'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import ui from '../../components/ui.module.css'

// Související obchody na stránce záznamu (firma, kontakt). Filtr jde na API, rozsah dat hlídá API (ADR-111, ADR-120).
export function RelatedDeals({ scope, query, labelledBy, emptyText }: { scope: string; query: Query; labelledBy: string; emptyText: string }) {
  const t = useT()
  const i18n = useI18n()
  const deals = usePaged<Deal>(['deals', scope], '/v1/deals', query)
  return (
    <>
      <ProblemAlert error={deals.error} />
      {deals.isPending ? (
        <Skeleton label={t('common.loading')} />
      ) : deals.items.length === 0 ? (
        <EmptyState text={emptyText} />
      ) : (
        <Table aria-labelledby={labelledBy} className={ui.table}>
          <TableHeader>
            <Column isRowHeader>{t('deals.field_name')}</Column>
            <Column>{t('deals.field_amount')}</Column>
            <Column>{t('common.status')}</Column>
            <Column>{t('deals.field_expected_close')}</Column>
          </TableHeader>
          <TableBody items={deals.items}>
            {(d) => (
              <Row id={d.id} href={`/deals/${d.id}`}>
                <Cell>{d.name}</Cell>
                <Cell>{i18n.money(d.amount.amount, d.amount.currency)}</Cell>
                <Cell>{t(`deals.status_${d.status}`)}</Cell>
                <Cell>{d.expected_close_date ? i18n.date(d.expected_close_date) : ''}</Cell>
              </Row>
            )}
          </TableBody>
        </Table>
      )}
      {deals.hasNextPage ? (
        <Button className={ui.button} onPress={() => void deals.fetchNextPage()}>
          {t('common.load_more')}
        </Button>
      ) : null}
    </>
  )
}
