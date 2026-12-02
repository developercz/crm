import { useT } from '../i18n/I18n'

// Neexistující záznam i záznam mimo rozsah dat vypadají stejně (ADR-28, UX 9).
export function NotFound() {
  const t = useT()
  return <p role="status">{t('error.not_found')}</p>
}
