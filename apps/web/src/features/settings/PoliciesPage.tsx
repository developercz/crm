import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Checkbox, CheckboxGroup, FieldError, Form, Input, Label, ListBox, ListBoxItem, Popover, Select, SelectValue, Switch, Text, TextArea, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { ExchangeRateList, Policies, PoliciesUpdate } from '../../api/types'
import { usePolicies, useUsers } from '../../api/hooks'
import { POLICIES, type PolicyMeta } from '../../api/catalog'
import { useI18n, useT } from '../../i18n/I18n'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { ConflictAlert } from '../../components/ConflictAlert'
import { useSession } from '../../app/Session'
import ui from '../../components/ui.module.css'
import styles from './Settings.module.css'
import { SubmitButton } from '../../components/SubmitButton'

type Values = Record<string, unknown>

// Hodnoty politik se porovnávají podle obsahu, seznam měn je pole (ADR-181).
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

// Politiky (UX 12, ADR-62, ADR-74): aktuální a výchozí hodnota, popis a způsob vyhodnocení. Změna se ukládá s důvodem
// do auditu a posílá jen změněné politiky s If-Match. Platí pro akce po změně, nepůsobí zpětně.
export function PoliciesPage() {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const queryClient = useQueryClient()
  const { nameOf } = useUsers()
  const policies = usePolicies()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<Values>({})
  const save = useMutation({
    mutationFn: ({ body, version }: { body: PoliciesUpdate; version: number }) => api.patch<Policies>('/v1/settings/policies', body, { ifMatch: version }),
    onSuccess: (updated) => {
      queryClient.setQueryData(['policies'], updated)
      setEditing(false)
      setDraft({})
    },
  })
  if (policies.isPending) return <Skeleton lines={8} label={t('common.loading')} />
  if (policies.error) return <ProblemAlert error={policies.error} />
  const data = policies.data
  const values = data.values as Values
  const current = (key: string) => (key in draft ? draft[key] : values[key])
  const changed = Object.keys(draft).filter((k) => !same(draft[k], values[k]))
  const conflict = save.error instanceof ApiError && save.error.status === 412
  const show = (p: PolicyMeta, v: unknown) =>
    p.type === 'boolean' ? t('policies.bool', { value: String(v) }) : p.enum ? t(`policies.value.${p.key}.${String(v)}`) : Array.isArray(v) ? i18n.list(v.map(String)) : typeof v === 'number' ? i18n.number(v) : String(v ?? '')

  return (
    <section aria-labelledby="policies-title">
      <div className={ui.toolbar}>
        <h2 id="policies-title">{t('settings.policies')}</h2>
        {!editing ? (
          <Button className={ui.button} onPress={() => setEditing(true)}>
            {t('common.edit')}
          </Button>
        ) : null}
      </div>
      {data.changed_at ? <p className={styles.changed}>{t('settings.changed', { name: nameOf(data.changed_by), date: i18n.dateTime(data.changed_at) })}</p> : null}
      <p className={ui.hint}>{t('policies.intro')}</p>
      {conflict ? (
        <ConflictAlert
          onReload={() => {
            save.reset()
            void queryClient.invalidateQueries({ queryKey: ['policies'] })
          }}
        />
      ) : null}
      <Form
        validationErrors={save.error instanceof ApiError && save.error.status === 422 ? save.error.fieldErrors() : {}}
        onSubmit={(e) => {
          e.preventDefault()
          const reason = String(new FormData(e.currentTarget).get('reason') ?? '').trim()
          if (!changed.length) return setEditing(false)
          save.mutate({ body: { values: Object.fromEntries(changed.map((k) => [k, draft[k]])) as PoliciesUpdate['values'], reason }, version: data.version })
        }}
      >
        {save.error && !conflict ? <ProblemAlert error={save.error} listErrors /> : null}
        {POLICIES.map((p) => (
          <div key={p.key} className={styles.policy}>
            <div>
              <h3 id={`policy-${p.key}`}>{t(`policies.${p.key}.label`)}</h3>
              <p className={ui.hint}>{t(`policies.${p.key}.help`)}</p>
              <span className={styles.tag}>
                {p.evaluation.mode === 'snapshot'
                  ? t('policies.snapshot', { types: i18n.list((p.evaluation.process_types ?? []).map((x) => t('processes.type', { type: x }))) })
                  : t('policies.current')}
              </span>
            </div>
            <div>
              {editing ? (
                <PolicyControl meta={p} value={current(p.key)} onChange={(v) => setDraft((d) => ({ ...d, [p.key]: v }))} />
              ) : (
                <span className={!same(values[p.key], p.default) ? styles.modified : undefined}>{show(p, values[p.key])}</span>
              )}
            </div>
            <div className={styles.default}>{t('policies.default', { value: show(p, p.default) })}</div>
          </div>
        ))}
        {editing ? (
          <>
            <TextField name="reason" isRequired maxLength={500} className={ui.field}>
              <Label>{t('settings.reason')}</Label>
              <TextArea rows={2} />
              <span className={ui.hint}>{t('settings.reason_hint')}</span>
              <FieldError className={ui.fieldError} />
            </TextField>
            <p className={ui.hint}>{t('policies.changes', { count: changed.length })}</p>
            <div className={ui.actions}>
              <Button
                className={ui.button}
                onPress={() => {
                  setEditing(false)
                  setDraft({})
                  save.reset()
                }}
              >
                {t('common.cancel')}
              </Button>
              <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={save.isPending || !changed.length}>
                {t('common.save')}
              </SubmitButton>
            </div>
          </>
        ) : null}
      </Form>
    </section>
  )
}

function PolicyControl({ meta, value, onChange }: { meta: PolicyMeta; value: unknown; onChange(v: unknown): void }) {
  const i18n = useI18n()
  const { t } = i18n
  // Rozepsaný text celého čísla podle zvyklostí jazyka (1 000 v češtině, 1.000 v němčině, 1,000 v angličtině).
  const [text, setText] = useState<string | null>(null)
  const parseInteger = (v: string) => i18n.parseDecimal(v, { maxFraction: 0, negative: (meta.minimum ?? 0) < 0 })
  const labelledBy = `policy-${meta.key}`
  if (meta.type === 'boolean') {
    return (
      <Switch aria-labelledby={labelledBy} isSelected={value === true} onChange={onChange} className={ui.switch}>
        <span className={ui.switchTrack} aria-hidden="true" />
        {t('policies.bool', { value: String(value === true) })}
      </Switch>
    )
  }
  if (meta.enum) {
    return (
      <Select aria-labelledby={labelledBy} selectedKey={String(value)} onSelectionChange={(k) => onChange(String(k))} className={ui.field}>
        <Button>
          <SelectValue />
        </Button>
        <Popover className={ui.popover}>
          <ListBox className={ui.listBox}>
            {meta.enum.map((v) => (
              <ListBoxItem key={v} id={v} className={ui.option}>
                {t(`policies.value.${meta.key}.${v}`)}
              </ListBoxItem>
            ))}
          </ListBox>
        </Popover>
      </Select>
    )
  }
  if (meta.type === 'array') {
    const list = Array.isArray(value) ? value.map(String) : []
    return meta.key === 'allowed_currencies' ? <CurrencyListControl labelledBy={labelledBy} value={list} onChange={onChange} /> : <TextListControl labelledBy={labelledBy} value={list} onChange={onChange} />
  }
  if (meta.type === 'integer') {
    return (
      <TextField
        aria-labelledby={labelledBy}
        value={text !== null && (parseInteger(text) === null ? value === text : Number(parseInteger(text)) === value) ? text : typeof value === 'number' ? i18n.decimalInput(value) : String(value ?? '')}
        onChange={(v) => {
          setText(v)
          const n = parseInteger(v)
          onChange(n === null ? v : Number(n))
        }}
        validate={(v) => {
          const n = parseInteger(v)
          return n === null || (meta.minimum !== undefined && Number(n) < meta.minimum) || (meta.maximum !== undefined && Number(n) > meta.maximum) ? t('policies.range', { min: meta.minimum ?? 0, max: meta.maximum ?? 0 }) : null
        }}
        className={ui.field}
      >
        <Input inputMode="numeric" />
        <FieldError className={ui.fieldError} />
      </TextField>
    )
  }
  return (
    <TextField aria-labelledby={labelledBy} value={String(value ?? '')} onChange={onChange} isRequired className={ui.field}>
      <Input />
      <FieldError className={ui.fieldError} />
    </TextField>
  )
}

// Seznam textových hodnot, jedna na řádek, například povolené domény webhooků (ADR-217). Prázdné řádky a opakování se
// zahodí, tvar položky ověří API podle schématu politiky.
function TextListControl({ labelledBy, value, onChange }: { labelledBy: string; value: string[]; onChange(v: string[]): void }) {
  const { t } = useI18n()
  const [text, setText] = useState(value.join('\n'))
  return (
    <TextField
      aria-labelledby={labelledBy}
      value={text}
      onChange={(v) => {
        setText(v)
        onChange([...new Set(v.split('\n').map((x) => x.trim().toLowerCase()).filter(Boolean))])
      }}
      className={ui.field}
    >
      <TextArea rows={Math.min(8, Math.max(2, value.length + 1))} />
      <Text slot="description" className={ui.hint}>
        {t('policies.list_hint')}
      </Text>
    </TextField>
  )
}

// Seznam měn obchodu (ADR-181). Nabízí CZK, měny posledního kurzovního lístku ČNB a měny, které politika už má, i kdyby
// z lístku zmizely. Zaškrtnutá měna se přidá na konec, pořadí ostatních zůstane. Ověření proti lístku dělá API.
function CurrencyListControl({ labelledBy, value, onChange }: { labelledBy: string; value: string[]; onChange(v: string[]): void }) {
  const i18n = useI18n()
  const { t } = i18n
  const api = useApi()
  const fxEnabled = useSession().moduleEnabled('fx')
  const latest = useQuery({ queryKey: ['fx', 'rates', 'latest'], enabled: fxEnabled, queryFn: () => api.get<ExchangeRateList>('/v1/exchange-rates'), retry: false })
  const listed = (latest.data?.items ?? []).map((r) => r.currency)
  const candidates = [...value, ...['CZK', ...listed.sort()].filter((c) => !value.includes(c))]
  return (
    <CheckboxGroup
      aria-labelledby={labelledBy}
      value={value}
      onChange={(next) => onChange([...value.filter((c) => next.includes(c)), ...next.filter((c) => !value.includes(c))])}
      isInvalid={!value.length}
      className={ui.field}
    >
      <div className={styles.currencyGrid}>
        {candidates.map((c) => (
          <Checkbox key={c} value={c} className={ui.checkbox}>
            {c} – {i18n.currencyName(c)}
          </Checkbox>
        ))}
      </div>
      <FieldError className={ui.fieldError}>{t('policies.currencies_empty')}</FieldError>
    </CheckboxGroup>
  )
}
