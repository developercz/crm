import type { ReactNode } from 'react'
import { useSearchParams } from 'react-router'
import { Column, type SortDescriptor } from 'react-aria-components'
import { useT } from '../i18n/I18n'
import ui from './ui.module.css'

// Řazení seznamu kliknutím na záhlaví (UX 5, ADR-125). Řazení je parametr sort v URL ve tvaru API,
// minus znamená sestupně, takže odkaz i uložený pohled ukážou stejné pořadí. Bez parametru řadí API od nejnovějšího.
export function useListSort() {
  const [params, setParams] = useSearchParams()
  const sort = params.get('sort') ?? undefined
  const sortDescriptor: SortDescriptor | undefined = sort
    ? { column: sort.replace(/^-/, ''), direction: sort.startsWith('-') ? 'descending' : 'ascending' }
    : undefined
  const onSortChange = (d: SortDescriptor) => {
    const next = new URLSearchParams(params)
    next.set('sort', `${d.direction === 'descending' ? '-' : ''}${String(d.column)}`)
    setParams(next)
  }
  return { sort, tableProps: { sortDescriptor, onSortChange } }
}

// Záhlaví sloupce, podle kterého jde řadit. Směr oznamuje čtečkám React Aria přes aria-sort, šipka je jen vizuální.
export function SortColumn({ id, isRowHeader, children }: { id: string; isRowHeader?: boolean; children: ReactNode }) {
  const t = useT()
  return (
    <Column id={id} isRowHeader={isRowHeader ?? false} allowsSorting className={ui.sortable}>
      {({ sortDirection }) => (
        <span className={ui.sortLabel} title={t('list.sort_hint')}>
          {children}
          <span aria-hidden="true" className={ui.sortIcon} data-direction={sortDirection ?? 'none'}>
            {sortDirection === 'ascending' ? '▲' : sortDirection === 'descending' ? '▼' : '↕'}
          </span>
        </span>
      )}
    </Column>
  )
}
