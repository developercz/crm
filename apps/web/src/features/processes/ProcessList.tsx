import { Cell, Column, Row, Table, TableBody, TableHeader } from 'react-aria-components'
import type { ProcessInstance } from '../../api/types'
import { usePaged } from '../../api/hooks'
import { localized, useI18n, useT } from '../../i18n/I18n'
import { EmptyState } from '../../components/EmptyState'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import ui from '../../components/ui.module.css'

// Podprocesy obchodu nebo leadu (UX 6). Otevírají detail podprocesu.
export function ProcessList({ parentType, parentId }: { parentType: 'deal' | 'lead'; parentId: string }) {
  const t = useT()
  const i18n = useI18n()
  const list = usePaged<ProcessInstance>(['processes', parentType, parentId], '/v1/processes', { parent_type: parentType, parent_id: parentId })
  if (list.isPending) return <Skeleton label={t('common.loading')} />
  if (list.error) return <ProblemAlert error={list.error} />
  if (!list.items.length) return <EmptyState text={t('processes.none')} />
  return (
    <Table aria-label={t('processes.list')} className={ui.table}>
      <TableHeader>
        <Column isRowHeader>{t('work.field_type')}</Column>
        <Column>{t('work.field_stage')}</Column>
        <Column>{t('common.status')}</Column>
      </TableHeader>
      <TableBody items={list.items}>
        {(p) => (
          <Row id={p.id} href={`/processes/${p.id}`}>
            <Cell>{t('processes.type', { type: p.type })}</Cell>
            <Cell>{localized(p.stage_name ?? '', p.stage_name_translations, i18n.locale)}</Cell>
            <Cell>{t('processes.status', { status: p.status })}</Cell>
          </Row>
        )}
      </TableBody>
    </Table>
  )
}
