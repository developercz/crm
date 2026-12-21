import { Button } from 'react-aria-components'
import { ApiError } from '../api/client'
import { useT } from '../i18n/I18n'
import { useOptionalSession } from '../app/Session'
import styles from './ui.module.css'

// Hlášení chyby z API (UX 9). Titulek a detail jsou už přeložené (ADR-110). Neznámá chyba dostane obecný text.
// 403 říká, že akce není povolená, název chybějícího oprávnění vidí jen správce. 404 nerozlišuje neexistenci
// a nedostupnost (ADR-28). 503 nabídne opakování, když ho obrazovka umí. Výjimkou je 503 module-disabled:
// část aplikace je vypnutá kill switchem a opakování nepomůže, dokud ji správce nezapne (ADR-137).
// 404 na opakovaný požadavek (Idempotent-Replayed) říká, že změna se provedla, ale záznam už uživatel nevidí (ADR-142).
// S listErrors ukáže i položky errors, například nesplněné brány u přechodu obchodu (UX 6.4).
export function ProblemAlert({ error, listErrors = false, onRetry }: { error: unknown; listErrors?: boolean; onRetry?: () => void }) {
  const t = useT()
  const session = useOptionalSession()
  if (!error) return null
  const p = error instanceof ApiError ? error.problem : null
  const status = error instanceof ApiError ? error.status : null
  const disabled = status === 503 && !!p?.type?.endsWith('/module-disabled')
  const goneAfterChange = status === 404 && error instanceof ApiError && error.replayed
  const title = disabled ? t('error.module_disabled') : status === 403 ? t('error.forbidden') : goneAfterChange ? t('error.replayed_not_found') : status === 404 ? t('error.not_found') : status === 503 ? t('error.unavailable') : (p?.title ?? t('error.generic'))
  const detail = disabled ? null : status === 403 ? (session?.can('crm:settings:admin') ? p?.detail : null) : status === 404 ? null : p?.detail
  return (
    <div role="alert" className={styles.alert}>
      <strong>{title}</strong>
      {detail ? <p>{detail}</p> : null}
      {listErrors && p?.errors?.length ? (
        <ul>
          {p.errors.map((e, i) => (
            <li key={i}>{e.message}</li>
          ))}
        </ul>
      ) : null}
      {status === 503 && !disabled && onRetry ? (
        <Button className={styles.button} onPress={onRetry}>
          {t('error.retry')}
        </Button>
      ) : null}
    </div>
  )
}
