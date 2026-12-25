import { useQuery } from '@tanstack/react-query'
import { Button } from 'react-aria-components'
import { useI18n, type I18n } from '../i18n/I18n'
import ui from './ui.module.css'

type Values = Record<string, unknown>

// Porovnání rozepsané změny s aktuálním záznamem po konfliktu 412 (UX 9).
export type ConflictCompare = {
  // Klíč dotazu na aktuální verzi, aby se porovnání načetlo jednou.
  queryKey: unknown[]
  load(): Promise<Values>
  // Záznam, ze kterého uživatel začal upravovat, a jeho rozepsané hodnoty.
  base: Values
  mine: Values
  // Zobrazení hodnoty, například jméno vlastníka místo identifikátoru.
  format?(field: string, value: unknown): string | null
}

// Popisky polí záznamů podle názvů v kontraktu. Neznámé pole se ukáže pod svým názvem.
const FIELD_LABELS: Record<string, string> = {
  name: 'deals.field_name',
  first_name: 'contacts.field_first_name',
  last_name: 'contacts.field_last_name',
  email: 'contacts.field_email',
  phone: 'contacts.field_phone',
  company_name: 'leads.field_company',
  source: 'leads.field_source',
  owner_id: 'common.owner',
  account_id: 'deals.field_account',
  amount: 'deals.field_amount',
  list_amount: 'deals.field_list_amount',
  expected_close_date: 'deals.field_expected_close',
  primary_contact_id: 'leads.field_contact',
}

// Hodnota pole podle jazyka uživatele: částka s měnou, kalendářní den, okamžik a číslo přes formáty i18n.
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/
const show = (i18n: I18n, v: unknown): string => {
  if (v === null || v === undefined || v === '') return '—'
  if (typeof v === 'object' && 'amount' in v && 'currency' in v) return i18n.money((v as { amount: string }).amount, (v as { currency: string }).currency)
  if (typeof v === 'number') return i18n.number(v)
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) return i18n.date(v)
  if (typeof v === 'string' && ISO_INSTANT.test(v)) return i18n.dateTime(v)
  return typeof v === 'object' ? JSON.stringify(v) : String(v)
}
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

// Záznam mezitím změnil jiný uživatel (UX 9). Přepsání nabídne jen formulář s rozepsanými hodnotami.
export function ConflictAlert({ onReload, onOverwrite, compare }: { onReload(): void; onOverwrite?: () => void; compare?: ConflictCompare }) {
  const i18n = useI18n()
  const { t } = i18n
  const latest = useQuery({ queryKey: [...(compare?.queryKey ?? ['conflict']), 'latest'], enabled: !!compare, queryFn: () => compare!.load(), staleTime: Infinity })
  const fields = compare ? Object.keys(compare.mine) : []
  const label = (f: string) => (FIELD_LABELS[f] ? t(FIELD_LABELS[f]) : f)
  const value = (f: string, v: unknown) => compare?.format?.(f, v) ?? show(i18n, v)
  return (
    <div role="alert" className={ui.alert}>
      <strong>{t('error.conflict')}</strong>
      {compare && latest.data && fields.length ? (
        <table className={ui.table}>
          <caption className="visually-hidden">{t('record.conflict_compare')}</caption>
          <thead>
            <tr>
              <th scope="col">{t('record.conflict_field')}</th>
              <th scope="col">{t('record.conflict_mine')}</th>
              <th scope="col">{t('record.conflict_theirs')}</th>
            </tr>
          </thead>
          <tbody>
            {fields.map((f) => {
              const changedByOther = !same(latest.data[f], compare.base[f])
              return (
                <tr key={f}>
                  <th scope="row">{label(f)}</th>
                  <td>{value(f, compare.mine[f])}</td>
                  <td>
                    {changedByOther ? <strong>{value(f, latest.data[f])}</strong> : value(f, latest.data[f])}
                    {changedByOther ? <span className={ui.hint}> · {t('record.conflict_changed')}</span> : null}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      ) : null}
      <div className={ui.actions}>
        <Button className={ui.button} onPress={onReload}>
          {t('record.conflict_reload')}
        </Button>
        {onOverwrite ? (
          <Button className={`${ui.button} ${ui.primary}`} onPress={onOverwrite}>
            {t('record.conflict_overwrite')}
          </Button>
        ) : null}
      </div>
    </div>
  )
}
