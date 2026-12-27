import { useState } from 'react'
import { Button } from 'react-aria-components'
import type { CustomField, CustomFieldEntity, CustomFieldHistoryEntry, CustomValue } from '../../api/types'
import { usePaged, useUsers } from '../../api/hooks'
import { localized, useI18n } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { useCustomFieldSchema } from './hooks'
import { displayValue } from './model'
import ui from '../../components/ui.module.css'
import styles from './CustomFields.module.css'

// Historie změn hodnot vlastních polí na detailu záznamu (ADR-207). Jen s oprávněním crm:custom_fields:history, načte se až
// po rozbalení. Hodnotu pole s osobním údajem bez zvláštního oprávnění API nevrátí a sekce to řekne textem, anonymizovanou
// hodnotu po výmazu také. Odkaz na záznam ukáže jako změnu bez popisku, protože starý odkaz už nemusí být v rozsahu dat.
export function CustomFieldHistory({ entity, recordId }: { entity: CustomFieldEntity; recordId: string }) {
  const { can } = useSession()
  const [open, setOpen] = useState(false)
  if (!can('crm:custom_fields:history')) return null
  return <HistorySection entity={entity} recordId={recordId} open={open} onToggle={() => setOpen((o) => !o)} />
}

function HistorySection({ entity, recordId, open, onToggle }: { entity: CustomFieldEntity; recordId: string; open: boolean; onToggle(): void }) {
  const i18n = useI18n()
  const { t } = i18n
  const id = `custom-history-${recordId}`
  return (
    <section className={styles.section} aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} className={styles.historyHeading}>
        <Button className={ui.button} aria-expanded={open} aria-controls={id} onPress={onToggle}>
          {t('custom_fields.history_title')}
        </Button>
      </h2>
      <div id={id} hidden={!open}>
        {open ? <HistoryList entity={entity} recordId={recordId} /> : null}
      </div>
    </section>
  )
}

function HistoryList({ entity, recordId }: { entity: CustomFieldEntity; recordId: string }) {
  const i18n = useI18n()
  const { t } = i18n
  const schema = useCustomFieldSchema(entity)
  const { nameOf } = useUsers()
  const history = usePaged<CustomFieldHistoryEntry>(['custom-fields', 'history', entity, recordId], `/v1/custom-fields/history/${entity}/${recordId}`, { limit: 20 })
  if (history.isPending || schema.isPending) return <Skeleton lines={3} label={t('common.loading')} />
  if (history.error) return <ProblemAlert error={history.error} />
  if (!history.items.length) return <p className={ui.hint}>{t('custom_fields.history_empty')}</p>
  const fields = new Map((schema.data?.fields ?? []).map((f) => [f.key, f]))
  return (
    <>
      <ol className={styles.history}>
        {history.items.map((h) => {
          const f = fields.get(h.field_key)
          const label = f ? localized(f.label, f.label_translations, i18n.locale) : h.field_key
          return (
            <li key={h.id}>
              <p className={styles.historyMeta}>
                {t('custom_fields.history_meta', { when: i18n.dateTime(h.changed_at), who: h.actor_id ? nameOf(h.actor_id) : t('custom_fields.history_system'), source: h.source })}
              </p>
              <p>
                <strong>{label}</strong>
                {': '}
                {h.anonymized ? t('custom_fields.history_anonymized') : h.value_restricted ? t('custom_fields.history_restricted') : t('custom_fields.history_change', { from: historyValue(f, h.old_value, i18n, nameOf), to: historyValue(f, h.new_value, i18n, nameOf) })}
              </p>
            </li>
          )
        })}
      </ol>
      {history.hasNextPage ? (
        <Button className={ui.button} onPress={() => void history.fetchNextPage()} isDisabled={history.isFetchingNextPage}>
          {t('common.load_more')}
        </Button>
      ) : null}
    </>
  )
}

function historyValue(f: CustomField | undefined, v: CustomValue | null | undefined, i18n: ReturnType<typeof useI18n>, nameOf: (id: string) => string): string {
  if (v === null || v === undefined) return i18n.t('custom_fields.history_empty_value')
  if (!f) return i18n.t('custom_fields.history_unknown_field')
  if (f.type === 'user' && typeof v === 'string') return nameOf(v)
  if (f.type === 'record') return i18n.t('custom_fields.history_record')
  return displayValue(f, v, i18n)
}
