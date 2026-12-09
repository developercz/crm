import { useUsers } from '../../api/hooks'
import { useI18n } from '../../i18n/I18n'

// Kdo a kdy naposledy změnil položku nastavení (UX 12, ADR-123). Záznamy z doby před ADR-123 údaj nemají.
export function Changed({ by, at }: { by?: string | null; at?: string | null }) {
  const i18n = useI18n()
  const { nameOf } = useUsers()
  if (!at) return <>—</>
  return <>{by ? `${i18n.dateTime(at)} · ${nameOf(by)}` : i18n.dateTime(at)}</>
}
