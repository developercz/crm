import { ApiError } from '../api/client'
import { useT } from '../i18n/I18n'
import styles from './ui.module.css'

// Hlášení chyby z API. Titulek a detail jsou už přeložené (ADR-110). Neznámá chyba dostane obecný text.
// S listErrors ukáže i položky errors, například nesplněné brány u přechodu obchodu (UX 6.4).
export function ProblemAlert({ error, listErrors = false }: { error: unknown; listErrors?: boolean }) {
  const t = useT()
  if (!error) return null
  const p = error instanceof ApiError ? error.problem : null
  return (
    <div role="alert" className={styles.alert}>
      <strong>{p?.title ?? t('error.generic')}</strong>
      {p?.detail ? <p>{p.detail}</p> : null}
      {listErrors && p?.errors?.length ? (
        <ul>
          {p.errors.map((e, i) => (
            <li key={i}>{e.message}</li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}
