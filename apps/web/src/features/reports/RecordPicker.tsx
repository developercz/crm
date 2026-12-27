import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Button, ComboBox, FieldError, Input, Label, ListBox, ListBoxItem, Popover } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import type { ReportRefLabels, ReportRefValue, SearchHit, SearchResults } from '../../api/types'
import { localized, useI18n, type I18n } from '../../i18n/I18n'
import ui from '../../components/ui.module.css'
import type { PickableRef } from './model'
import styles from './Reports.module.css'

// Výběr konkrétní firmy, kontaktu, leadu nebo obchodu ve filtru hledáním (ADR-192). Hledá globální hledání v rozsahu dat
// uživatele (ADR-112), uložená definice i filtr dashboardu nesou jen id. Popisek uloženého id se načte až při zobrazení
// z /v1/reports/ref-labels, takže záznam mimo rozsah, bez oprávnění nebo po výmazu se ukáže jako nedostupný.

// Zdroj popisků: reporty (ADR-192), nebo popisky vlastních polí se stejnými pravidly rozsahu pro editor validačních
// pravidel, který oprávnění k reportům nevyžaduje (ADR-198, ADR-209).
export type LabelSource = 'reports' | 'custom-fields'
const LABEL_PATH: Record<LabelSource, string> = { reports: '/v1/reports/ref-labels', 'custom-fields': '/v1/custom-fields/ref-labels' }

export function useRefLabels(kind: PickableRef | null, ids: string[], source: LabelSource = 'reports') {
  const api = useApi()
  const wanted = [...new Set(ids)].sort()
  const q = useQuery({
    queryKey: [source, 'ref-labels', kind, wanted.join(',')],
    enabled: !!kind && wanted.length > 0,
    queryFn: () => api.get<ReportRefLabels>(LABEL_PATH[source], { kind: kind!, ids: wanted.join(',') }),
    staleTime: 60_000,
  })
  return new Map((q.data?.items ?? []).map((v) => [v.id, v]))
}

// Text uloženého záznamu: popisek, přeložená značka po výmazu, nebo nedostupný záznam.
export function refText(i18n: I18n, v: ReportRefValue | undefined): string {
  if (!v) return ''
  if (v.anonymized) return i18n.t('common.anonymized')
  if (v.restricted || v.label === null || v.label === undefined) return i18n.t('reports.record_unavailable')
  return localized(v.label, v.label_translations, i18n.locale)
}

export function RecordPicker({ kind, label, value, onChange, error, className, labelSource = 'reports' }: { kind: PickableRef; label: string; value: string | null; onChange(id: string | null): void; error?: string | null; className?: string; labelSource?: LabelSource }) {
  const i18n = useI18n()
  const { t } = i18n
  const api = useApi()
  const labels = useRefLabels(kind, value ? [value] : [], labelSource)
  const current = value ? labels.get(value) : undefined
  const [text, setText] = useState('')
  // Popisek uloženého id doplní pole, jakmile ho API vrátí, ruční psaní ho přepíše.
  useEffect(() => {
    if (current) setText(refText(i18n, current))
  }, [current?.id, current?.label, current?.restricted, current?.anonymized])
  const term = text.trim()
  const search = useQuery({
    queryKey: ['reports', 'record-search', kind, term],
    enabled: term.length >= 2 && term !== refText(i18n, current),
    queryFn: () => api.get<SearchResults>('/v1/search', { q: term, type: kind, limit: 8 }),
  })
  const hits = search.data?.groups.find((g) => g.type === kind)?.items ?? []
  const unavailable = !!current && (current.restricted || current.anonymized)
  return (
    <div className={`${styles.picker} ${className ?? ''}`}>
      <ComboBox
        className={ui.field}
        items={hits}
        inputValue={text}
        onInputChange={setText}
        selectedKey={hits.some((h) => h.id === value) ? value : null}
        onSelectionChange={(k) => {
          if (k === null) return
          const hit = hits.find((h) => h.id === String(k))
          if (hit) setText(hit.title)
          onChange(String(k))
        }}
        menuTrigger="input"
        allowsEmptyCollection
        isInvalid={!!error}
      >
        <Label>{label}</Label>
        <Input placeholder={t('reports.record_placeholder', { kind })} />
        <FieldError className={ui.fieldError}>{error}</FieldError>
        <Popover className={ui.popover}>
          <ListBox className={ui.listBox} renderEmptyState={() => <p className={ui.hint}>{term.length < 2 ? t('search.hint', { min: 2 }) : t('search.no_results')}</p>}>
            {(h: SearchHit) => (
              <ListBoxItem id={h.id} textValue={h.title} className={ui.option}>
                {h.title}
                {h.subtitle ? <span className={ui.hint}> · {h.subtitle}</span> : null}
              </ListBoxItem>
            )}
          </ListBox>
        </Popover>
      </ComboBox>
      {unavailable ? <p className={ui.hint}>{t('reports.record_unavailable_hint')}</p> : null}
      {value ? (
        <Button
          className={ui.button}
          onPress={() => {
            setText('')
            onChange(null)
          }}
          aria-label={t('reports.record_clear', { label })}
        >
          {t('reports.record_clear_short')}
        </Button>
      ) : null}
    </div>
  )
}

// Více záznamů pro podmínky in a not_in: vybrané jako seznam s odebráním a hledání dalšího.
export function RecordMultiPicker({ kind, label, value, onChange, error, labelSource = 'reports' }: { kind: PickableRef; label: string; value: string[]; onChange(ids: string[]): void; error?: string | null; labelSource?: LabelSource }) {
  const i18n = useI18n()
  const { t } = i18n
  const labels = useRefLabels(kind, value, labelSource)
  const [key, setKey] = useState(0)
  return (
    <div className={styles.grow}>
      {value.length ? (
        <ul className={styles.chosen} aria-label={t('reports.record_chosen', { label })}>
          {value.map((id) => (
            <li key={id}>
              <span>{refText(i18n, labels.get(id)) || t('common.loading')}</span>
              <Button className={ui.button} onPress={() => onChange(value.filter((x) => x !== id))} aria-label={t('reports.remove_named', { name: refText(i18n, labels.get(id)) })}>
                {t('reports.remove')}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <RecordPicker
        key={key}
        kind={kind}
        labelSource={labelSource}
        label={t('reports.record_add', { label })}
        value={null}
        error={error ?? null}
        onChange={(id) => {
          if (id && !value.includes(id) && value.length < 100) onChange([...value, id])
          setKey((k) => k + 1)
        }}
      />
    </div>
  )
}
