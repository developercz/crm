import { useSearchParams } from 'react-router'
import type { SortDescriptor } from 'react-aria-components'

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
