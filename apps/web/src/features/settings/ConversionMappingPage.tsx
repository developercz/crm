import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, FieldError, Form, Label, ListBox, ListBoxItem, Popover, Select, SelectValue } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { CustomField, LeadConversionMapping } from '../../api/types'
import { useI18n } from '../../i18n/I18n'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { EmptyState } from '../../components/EmptyState'
import { ConflictAlert } from '../../components/ConflictAlert'
import { Changed } from './ChangedCell'
import { fieldLabel } from '../customFields/model'
import ui from '../../components/ui.module.css'
import styles from './Settings.module.css'
import { SubmitButton } from '../../components/SubmitButton'

const TARGETS = ['account', 'contact', 'deal'] as const
type Target = (typeof TARGETS)[number]
type ItemDraft = { lead_field: string; target_entity: Target; target_field: string }

// Typ zdroje a cíle sedí stejně jako v API: stejný typ, text do dlouhého textu, číslo do čísla s aspoň stejným počtem míst
// a odkaz na záznam stejné entity (ADR-203).
export function compatible(source: CustomField, target: CustomField): boolean {
  if (source.type === 'text' && target.type === 'long_text') return true
  if (source.type !== target.type) return false
  if (source.type === 'number') return (target.scale ?? 0) >= (source.scale ?? 0)
  if (source.type === 'record') return source.ref_entity === target.ref_entity
  return true
}

// Pole spravované integrací (owner_client_id) nesmí být zdrojem ani cílem mapování, editor ho nenabízí a API ho odmítne (ADR-254).
export const managedByIntegration = (f: CustomField | undefined) => !!f?.owner_client_id

// Přenos vlastních polí leadu do nové firmy, kontaktu a obchodu při konverzi (ADR-203).
export function ConversionMappingPage() {
  const i18n = useI18n()
  const { t } = i18n
  const api = useApi()
  const queryClient = useQueryClient()
  const mapping = useQuery({ queryKey: ['lead-conversion-mapping'], queryFn: () => api.get<LeadConversionMapping>('/v1/settings/lead-conversion-mapping') })
  const fields = useQuery({ queryKey: ['custom-fields', 'admin', 'all'], queryFn: () => api.get<{ items: CustomField[] }>('/v1/settings/custom-fields', { include_archived: true }) })
  const [draft, setDraft] = useState<ItemDraft[] | null>(null)
  const [clientErrors, setClientErrors] = useState<Record<string, string>>({})
  const items = draft ?? (mapping.data?.items as ItemDraft[] | undefined) ?? []
  const save = useMutation({
    mutationFn: (next: ItemDraft[]) => api.put<LeadConversionMapping>('/v1/settings/lead-conversion-mapping', { items: next }, { ifMatch: mapping.data!.version }),
    onSuccess: async () => {
      setDraft(null)
      await queryClient.invalidateQueries({ queryKey: ['lead-conversion-mapping'] })
    },
  })
  if (mapping.isPending || fields.isPending) return <Skeleton label={t('common.loading')} />
  if (mapping.error || fields.error) return <ProblemAlert error={mapping.error ?? fields.error} />
  const all = fields.data!.items
  const find = (entity: string, key: string) => all.find((f) => f.entity === entity && f.key === key)
  // Uložená položka s polem, které mezitím začala spravovat integrace, zůstane vidět, aby ji šlo odebrat.
  const leadFields = all.filter((f) => f.entity === 'lead' && ((f.status === 'active' && !managedByIntegration(f)) || items.some((i) => i.lead_field === f.key)))
  const serverErrors = save.error instanceof ApiError && save.error.status === 422 ? save.error.fieldErrors() : {}
  const errors = { ...serverErrors, ...clientErrors }
  // Úprava skryje chyby posledního uložení, aby označené pole neblokovalo další odeslání formuláře.
  const edit = (next: ItemDraft[]) => {
    setDraft(next)
    setClientErrors({})
    if (save.error) save.reset()
  }
  const set = (i: number, patch: Partial<ItemDraft>) => edit(items.map((x, j) => (j === i ? { ...x, ...patch } : x)))
  const validate = (next: ItemDraft[]) => {
    const found: Record<string, string> = {}
    const targets = new Set<string>()
    next.forEach((it, i) => {
      const source = find('lead', it.lead_field)
      const target = find(it.target_entity, it.target_field)
      if (!source) found[`items.${i}.lead_field`] = t('conversion_mapping.source_required')
      else if (managedByIntegration(source)) found[`items.${i}.lead_field`] = t('api.conversion_mapping.pole_spravuje_integrace')
      if (!target) found[`items.${i}.target_field`] = t('conversion_mapping.target_required')
      else if (managedByIntegration(target)) found[`items.${i}.target_field`] = t('api.conversion_mapping.pole_spravuje_integrace')
      else if (source && !compatible(source, target)) found[`items.${i}.target_field`] = t('api.conversion_mapping.typy_nesedi', { source: source.type, target: target.type })
      const key = `${it.target_entity}:${it.target_field}`
      if (targets.has(key)) found[`items.${i}.target_field`] = t('api.conversion_mapping.cil_ma_vic_zdroju')
      targets.add(key)
    })
    return found
  }
  return (
    <section aria-labelledby="conversion-mapping-title">
      <h2 id="conversion-mapping-title">{t('settings.lead_conversion')}</h2>
      <p className={ui.hint}>{t('conversion_mapping.intro')}</p>
      {mapping.data!.changed_at ? <Changed by={mapping.data!.changed_by ?? null} at={mapping.data!.changed_at ?? null} /> : null}
      {save.error instanceof ApiError && save.error.status === 412 ? (
        <ConflictAlert
          onReload={() => {
            save.reset()
            setDraft(null)
            void queryClient.invalidateQueries({ queryKey: ['lead-conversion-mapping'] })
          }}
        />
      ) : save.error && !Object.keys(serverErrors).length ? (
        <ProblemAlert error={save.error} />
      ) : null}
      <Form
        validationErrors={errors}
        onSubmit={(e) => {
          e.preventDefault()
          const found = validate(items)
          setClientErrors(found)
          if (Object.keys(found).length) return
          save.mutate(items)
        }}
      >
        {!items.length ? <EmptyState text={t('conversion_mapping.empty')} /> : null}
        <ol className={styles.conditionList}>
          {items.map((it, i) => {
            const source = find('lead', it.lead_field)
            const targets = all.filter((f) => f.entity === it.target_entity && ((f.status === 'active' && !managedByIntegration(f)) || f.key === it.target_field) && (!source || compatible(source, f)))
            return (
              <li key={i} className={styles.mappingRow}>
                <Select selectedKey={it.lead_field || null} onSelectionChange={(k) => set(i, { lead_field: String(k), target_field: '' })} isInvalid={!!errors[`items.${i}.lead_field`]} className={ui.field}>
                  <Label>{t('conversion_mapping.lead_field_n', { n: i + 1 })}</Label>
                  <Button>
                    <SelectValue />
                  </Button>
                  <FieldError className={ui.fieldError}>{errors[`items.${i}.lead_field`]}</FieldError>
                  <Popover className={ui.popover}>
                    <ListBox className={ui.listBox} items={leadFields.map((f) => ({ id: f.key, name: fieldLabel(f, i18n.locale) }))}>
                      {(o) => (
                        <ListBoxItem id={o.id} className={ui.option}>
                          {o.name}
                        </ListBoxItem>
                      )}
                    </ListBox>
                  </Popover>
                </Select>
                <Select selectedKey={it.target_entity} onSelectionChange={(k) => set(i, { target_entity: k as Target, target_field: '' })} className={ui.field}>
                  <Label>{t('conversion_mapping.target_entity_n', { n: i + 1 })}</Label>
                  <Button>
                    <SelectValue />
                  </Button>
                  <Popover className={ui.popover}>
                    <ListBox className={ui.listBox} items={TARGETS.map((id) => ({ id }))}>
                      {(o) => (
                        <ListBoxItem id={o.id} className={ui.option}>
                          {t('conversion_mapping.target', { entity: o.id })}
                        </ListBoxItem>
                      )}
                    </ListBox>
                  </Popover>
                </Select>
                <Select selectedKey={it.target_field || null} onSelectionChange={(k) => set(i, { target_field: String(k) })} isInvalid={!!errors[`items.${i}.target_field`]} className={ui.field}>
                  <Label>{t('conversion_mapping.target_field_n', { n: i + 1 })}</Label>
                  <Button>
                    <SelectValue />
                  </Button>
                  <FieldError className={ui.fieldError}>{errors[`items.${i}.target_field`]}</FieldError>
                  <Popover className={ui.popover}>
                    <ListBox className={ui.listBox} items={targets.map((f) => ({ id: f.key, name: fieldLabel(f, i18n.locale) }))} renderEmptyState={() => t('conversion_mapping.no_compatible')}>
                      {(o) => (
                        <ListBoxItem id={o.id} className={ui.option}>
                          {o.name}
                        </ListBoxItem>
                      )}
                    </ListBox>
                  </Popover>
                </Select>
                <Button className={ui.button} onPress={() => edit(items.filter((_, j) => j !== i))} aria-label={t('conversion_mapping.remove_n', { n: i + 1 })}>
                  {t('conversion_mapping.remove')}
                </Button>
              </li>
            )
          })}
        </ol>
        <div className={ui.actions}>
          <Button className={ui.button} onPress={() => edit([...items, { lead_field: '', target_entity: 'account', target_field: '' }])}>
            {t('conversion_mapping.add')}
          </Button>
          <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={save.isPending || draft === null}>
            {t('common.save')}
          </SubmitButton>
        </div>
      </Form>
    </section>
  )
}
