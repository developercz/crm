import type { ReactNode } from 'react'
import type { CustomFieldEntity, CustomValues } from '../../api/types'
import { useI18n } from '../../i18n/I18n'
import { CustomFieldsSection, CustomValueRow } from '../customFields/CustomFieldsSection'
import { CustomFieldHistory } from '../customFields/CustomFieldHistory'
import { useCustomFieldSchema } from '../customFields/hooks'
import { detailFields } from '../customFields/model'
import { useEffectiveLayout } from './hooks'
import { placeFields } from './model'
import record from '../../components/record.module.css'
import styles from './Layouts.module.css'

export type DetailItems = Record<string, { label: string; value: ReactNode }>

// Podrobnosti záznamu v sekcích rozložení přihlášeného (ADR-202). Stránka předá pole, která umí ukázat, v pořadí bez
// rozložení. Pole, které rozložení nemá, se neukáže, ale API ho dál vrací, rozložení není ochrana dat. Vlastní pole mimo
// rozložení ukáže sekce Další údaje.
// recordId zapne historii změn vlastních polí záznamu (ADR-207).
export function LayoutDetail({ entity, items, values, recordId }: { entity: CustomFieldEntity; items: DetailItems; values: CustomValues | undefined; recordId?: string }) {
  const { locale } = useI18n()
  const layout = useEffectiveLayout(entity)
  const schema = useCustomFieldSchema(entity)
  const custom = detailFields(schema.data?.fields ?? [], values)
  const { sections } = placeFields(layout.data, Object.keys(items), custom, locale)
  const builtin = !layout.data || layout.data.source === 'builtin'
  const byKey = new Map(custom.map((f) => [`custom.${f.key}`, f]))
  const placedCustom = new Set(sections.flatMap((s) => s.items.map((i) => i.field)).filter((f) => f.startsWith('custom.')).map((f) => f.slice('custom.'.length)))
  return (
    <>
      {sections.map((s) => {
        const rows = s.items.map((item) => {
          const f = byKey.get(item.field)
          if (f) return <CustomValueRow key={item.field} field={f} values={values} />
          const it = items[item.field]
          return it ? (
            <DetailRow key={item.field} label={it.label}>
              {it.value}
            </DetailRow>
          ) : null
        })
        const list = <dl className={record.fields}>{rows}</dl>
        if (builtin || !s.label) return <div key={s.key}>{list}</div>
        return (
          <section key={s.key} aria-labelledby={`layout-${entity}-${s.key}`} className={styles.section}>
            <h2 id={`layout-${entity}-${s.key}`} className={styles.heading}>
              {s.label}
            </h2>
            {s.columns === 2 ? (
              <div className={styles.container}>
                <div className={styles.detailTwo}>{splitColumns(rows)}</div>
              </div>
            ) : (
              list
            )}
          </section>
        )
      })}
      <CustomFieldsSection entity={entity} values={values} placed={placedCustom} />
      {recordId ? <CustomFieldHistory entity={entity} recordId={recordId} /> : null}
    </>
  )
}

function DetailRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </>
  )
}

// Dva sloupce detailu: pole se rozdělí po řádcích zleva doprava, každý sloupec je samostatný seznam popisků a hodnot.
function splitColumns(rows: ReactNode[]) {
  const present = rows.filter(Boolean)
  const left = present.filter((_, i) => i % 2 === 0)
  const right = present.filter((_, i) => i % 2 === 1)
  return (
    <>
      <dl className={record.fields}>{left}</dl>
      {right.length ? <dl className={record.fields}>{right}</dl> : null}
    </>
  )
}
