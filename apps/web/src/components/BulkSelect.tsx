import { useState } from 'react'
import { Cell, Checkbox, Column, type Selection } from 'react-aria-components'
import { useT } from '../i18n/I18n'
import ui from './ui.module.css'

// Výběr řádků pohledu pro hromadné akce (UX 5). Klik na řádek dál otevírá záznam, vybírá se zaškrtávacím políčkem.
export function useBulkSelection<T extends { id: string }>(items: T[]) {
  const [selected, setSelected] = useState<Selection>(new Set())
  const chosen = selected === 'all' ? items : items.filter((i) => selected.has(i.id))
  return { selected, setSelected, chosen, clear: () => setSelected(new Set()) }
}

// Pevná šířka platí jen v tabulce s měnitelnou šířkou sloupců, jinak se nepoužije.
export function SelectAllColumn() {
  const t = useT()
  return (
    <Column width={48} minWidth={48}>
      <Checkbox slot="selection" aria-label={t('bulk.select_all')} className={ui.checkbox} />
    </Column>
  )
}

// Přístupný název doplní React Aria podle záhlaví řádku, například „Vybrat Firma 00“.
export function SelectCell() {
  const t = useT()
  return (
    <Cell>
      <Checkbox slot="selection" aria-label={t('bulk.select_row')} className={ui.checkbox} />
    </Cell>
  )
}
