import { useMemo, useState, type ReactNode } from 'react'
import {
  Button,
  Cell,
  Checkbox,
  Collection,
  Column,
  ColumnResizer,
  Dialog,
  DialogTrigger,
  Group,
  Heading,
  Popover,
  ResizableTableContainer,
  Row,
  Table,
  TableBody,
  TableHeader,
  type Key,
  type TableProps,
} from 'react-aria-components'
import { useT } from '../i18n/I18n'
import { useOptionalSession } from '../app/Session'
import { SelectAllColumn, SelectCell } from './BulkSelect'
import ui from './ui.module.css'

// Sloupce seznamu (UX 5, ADR-121). Katalog sloupců patří obrazovce, id sloupce je název pole v API,
// takže řaditelný sloupec má stejné id jako hodnota parametru sort. Povinný sloupec je záhlaví řádku a skrýt nejde.
export type ListColumn<T> = { id: string; label: string; cell(item: T): ReactNode; sortable?: boolean; required?: boolean }

// Výběr, pořadí a šířky sloupců si pamatuje prohlížeč pro každého uživatele a seznam.
// Uložený pohled nese výběr a pořadí, šířka je jen nastavení obrazovky.
type Stored = { ids: string[] | null; widths: Record<string, number> }

function read(key: string): Stored {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? 'null') as Partial<Stored> | null
    return {
      ids: Array.isArray(v?.ids) ? v.ids.filter((x): x is string => typeof x === 'string') : null,
      widths: v?.widths && typeof v.widths === 'object' ? v.widths : {},
    }
  } catch {
    return { ids: null, widths: {} }
  }
}

export type ListColumns<T> = ReturnType<typeof useListColumns<T>>

export function useListColumns<T>(list: string, catalog: ListColumn<T>[], defaults: string[]) {
  const session = useOptionalSession()
  const key = `crm.columns.${list}.${session?.user.id ?? ''}`
  const [stored, setStored] = useState<Stored>(() => read(key))
  const write = (next: Stored) => {
    localStorage.setItem(key, JSON.stringify(next))
    setStored(next)
  }
  const known = new Set(catalog.map((c) => c.id))
  const required = catalog.filter((c) => c.required).map((c) => c.id)
  const normalize = (ids: string[]) => {
    const valid = [...new Set(ids)].filter((id) => known.has(id))
    return [...required.filter((r) => !valid.includes(r)), ...valid]
  }
  // Stejný výběr musí dát stejné pole. Tabulka podle ids zneplatňuje cache vykreslených řádků, a kdyby pole vznikalo
  // při každém vykreslení znovu, překreslila by všechny řádky při každé změně obrazovky, například při výběru řádku.
  const selection = (stored.ids?.length ? stored.ids : defaults).join()
  const shape = catalog.map((c) => `${c.id}${c.required ? '*' : ''}`).join()
  const ids = useMemo(() => normalize(selection.split(',').filter(Boolean)), [selection, shape])
  const isDefault = ids.join() === normalize(defaults).join()
  return {
    list,
    catalog,
    ids,
    isDefault,
    columns: ids.map((id) => catalog.find((c) => c.id === id)!),
    widths: stored.widths,
    // Prázdný výběr nebo null vrací výchozí sloupce.
    setIds: (next: string[] | null) => {
      const n = next?.length ? normalize(next) : null
      write({ ...stored, ids: n && n.join() !== normalize(defaults).join() ? n : null })
    },
    setWidths: (widths: Record<string, number>) => write({ ...stored, widths }),
  }
}

// Tabulka seznamu se sloupci podle výběru uživatele, výběrem řádků pro hromadné akce a řazením.
export function ListTable<T extends { id: string }>({
  labelledBy,
  items,
  columns,
  href,
  tableProps,
  dependencies = [],
}: {
  labelledBy: string
  items: T[]
  columns: ListColumns<T>
  href(item: T): string
  tableProps: Partial<TableProps>
  dependencies?: unknown[]
}) {
  const t = useT()
  // Řádky se vykreslují znovu jen při změně sloupců, jazyka nebo dat, na kterých závisí buňky (dependencies).
  // Bez t v závislostech by po změně jazyka zůstaly řádky v původním jazyce.
  const rowDependencies = [columns.ids, t, ...dependencies]
  // Stisk tlačítka řadí vzestupně, opakovaný stisk téhož sloupce sestupně, stejně jako klik na záhlaví.
  const saveWidths = (sizes: Map<Key, unknown>) => {
    const widths: Record<string, number> = {}
    for (const [id, size] of sizes) if (typeof size === 'number' && columns.ids.includes(String(id))) widths[String(id)] = Math.round(size)
    columns.setWidths(widths)
  }
  return (
    <ResizableTableContainer className={ui.tableContainer} onResizeEnd={saveWidths}>
      <Table aria-labelledby={labelledBy} className={ui.table} {...tableProps}>
        <TableHeader dependencies={[columns.ids]}>
          <SelectAllColumn />
          <Collection items={columns.columns}>
            {(c) => (
              <Column
                id={c.id}
                isRowHeader={c.required ?? false}
                allowsSorting={c.sortable ?? false}
                defaultWidth={columns.widths[c.id] ?? null}
                minWidth={80}
                className={c.sortable ? `${ui.listColumn} ${ui.sortable}` : ui.listColumn}
              >
                {({ sortDirection }) => (
                  <div className={ui.columnHeader}>
                    {/* Úchyt šířky by jinak převzal fokus záhlaví. Zaměřitelný obal názvu drží fokus v záhlaví,
                        takže Enter řadí jako klik a úchyt je další zastávka šipkou (WCAG 2.1.1, vzor React Aria). */}
                    <Group role="presentation" tabIndex={-1} className={ui.sortLabel}>
                      {c.label}
                      {c.sortable ? (
                        <span aria-hidden="true" className={ui.sortIcon} data-direction={sortDirection ?? 'none'}>
                          {sortDirection === 'ascending' ? '▲' : sortDirection === 'descending' ? '▼' : '↕'}
                        </span>
                      ) : null}
                    </Group>
                    <ColumnResizer className={ui.resizer} aria-label={t('columns.resize', { column: c.label })} />
                  </div>
                )}
              </Column>
            )}
          </Collection>
        </TableHeader>
        <TableBody items={items} dependencies={rowDependencies}>
          {(item) => (
            <Row id={item.id} href={href(item)} columns={columns.columns} dependencies={rowDependencies}>
              <SelectCell />
              <Collection items={columns.columns}>{(c) => <Cell>{c.cell(item)}</Cell>}</Collection>
            </Row>
          )}
        </TableBody>
      </Table>
    </ResizableTableContainer>
  )
}

// Volba sloupců (UX 5). Zaškrtnutí sloupec přidá na konec, šipky mění pořadí, obnovení vrátí výchozí sloupce.
export function ColumnChooser<T>({ columns }: { columns: ListColumns<T> }) {
  const t = useT()
  const shown = columns.ids
  const ordered = [...columns.columns, ...columns.catalog.filter((c) => !shown.includes(c.id))]
  const move = (id: string, by: number) => {
    const next = [...shown]
    const i = next.indexOf(id)
    const j = i + by
    if (j < 0 || j >= next.length) return
    ;[next[i], next[j]] = [next[j]!, next[i]!]
    columns.setIds(next)
  }
  return (
    <DialogTrigger>
      <Button className={ui.button}>{t('columns.open')}</Button>
      <Popover className={ui.popover} placement="bottom end">
        <Dialog className={ui.columnDialog} aria-labelledby={`columns-${columns.list}`}>
          <Heading slot="title" id={`columns-${columns.list}`} className={ui.columnTitle}>
            {t('columns.title')}
          </Heading>
          <ul className={ui.columnList}>
            {ordered.map((c) => {
              const index = shown.indexOf(c.id)
              return (
                <li key={c.id} className={ui.columnItem}>
                  <Checkbox
                    className={ui.checkbox}
                    isSelected={index >= 0}
                    isDisabled={c.required ?? false}
                    onChange={(on) => columns.setIds(on ? [...shown, c.id] : shown.filter((id) => id !== c.id))}
                  >
                    {c.label}
                  </Checkbox>
                  {index >= 0 ? (
                    <span className={ui.rowActions}>
                      <Button
                        className={ui.iconButton}
                        aria-label={t('columns.move_up', { column: c.label })}
                        isDisabled={index === 0}
                        onPress={() => move(c.id, -1)}
                      >
                        <span aria-hidden="true">↑</span>
                      </Button>
                      <Button
                        className={ui.iconButton}
                        aria-label={t('columns.move_down', { column: c.label })}
                        isDisabled={index === shown.length - 1}
                        onPress={() => move(c.id, 1)}
                      >
                        <span aria-hidden="true">↓</span>
                      </Button>
                    </span>
                  ) : null}
                </li>
              )
            })}
          </ul>
          <Button className={ui.button} onPress={() => columns.setIds(null)}>
            {t('columns.reset')}
          </Button>
        </Dialog>
      </Popover>
    </DialogTrigger>
  )
}
