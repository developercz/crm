import { ApiError } from '../api/client'
import { useT } from '../i18n/I18n'
import styles from './ui.module.css'

// Hlášení chyby z API. Titulek a detail jsou už přeložené (ADR-110). Neznámá chyba dostane obecný text.
export function ProblemAlert({ error }: { error: unknown }) {
  const t = useT()
  if (!error) return null
  const p = error instanceof ApiError ? error.problem : null
  return (
    <div role="alert" className={styles.alert}>
      <strong>{p?.title ?? t('error.generic')}</strong>
      {p?.detail ? <p>{p.detail}</p> : null}
    </div>
  )
}
