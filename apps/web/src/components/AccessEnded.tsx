import { Link } from 'react-router'
import { useT } from '../i18n/I18n'
import { useSession } from '../app/Session'

// Záznam, který uživatel viděl jen výjimkou řešitele, po zániku přidělení (ADR-92, ADR-99, ADR-175). Na rozdíl od NotFound
// klient ví, že záznam existoval a přístup skončil, protože ho předtím sám načetl s access resolver. Nic nového to neprozradí.
export function AccessEnded({ message }: { message?: string }) {
  const t = useT()
  const { can } = useSession()
  return (
    <section aria-labelledby="access-ended-title">
      <h1 id="access-ended-title">{t('record.access_ended_title')}</h1>
      <p role="status">{message ?? t('record.access_ended')}</p>
      {can('crm:processes:write') ? (
        <p>
          <Link to="/work">{t('processes.back_to_work')}</Link>
        </p>
      ) : null}
    </section>
  )
}
