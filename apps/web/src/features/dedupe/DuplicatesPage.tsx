import { useRef, useState } from 'react'
import { Link } from 'react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Radio, RadioGroup, Label } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import type { Account, Contact, CustomField, CustomValue, CustomValues, DedupeCandidate, DedupeDecision, Lead, Page } from '../../api/types'
import { usePolicies, useUsers } from '../../api/hooks'
import { useCustomFieldSchema } from '../customFields/hooks'
import { displayValue } from '../customFields/model'
import { localized, useI18n, useT } from '../../i18n/I18n'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { EmptyState } from '../../components/EmptyState'
import { contactName } from '../contacts/names'
import ui from '../../components/ui.module.css'
import styles from './Duplicates.module.css'

type Entity = DedupeCandidate['entity_type']
const PATH: Record<Entity, string> = { account: 'accounts', contact: 'contacts', lead: 'leads' }

// Fronta duplicit (ADR-68, ADR-79, ADR-82, ADR-92). Ukazuje jen shody, jejichž oba záznamy jsou v rozsahu dat uživatele.
// Co přijetí udělá, určuje politika dedupe_accept_action: sloučení, nebo jen vazba záznamů.
export function DuplicatesPage() {
  const t = useT()
  const api = useApi()
  const policies = usePolicies()
  const list = useQuery({ queryKey: ['dedupe', 'open'], queryFn: () => api.get<Page<DedupeCandidate>>('/v1/dedupe/candidates', { status: 'open', limit: 50 }) })
  const action = String(policies.data?.values.dedupe_accept_action ?? 'merge')
  return (
    <section aria-labelledby="duplicates-title">
      <h1 id="duplicates-title">{t('nav.duplicates')}</h1>
      <p className={ui.hint}>{t('dedupe.intro', { action })}</p>
      {list.isPending ? (
        <Skeleton lines={4} label={t('common.loading')} />
      ) : list.error ? (
        <ProblemAlert error={list.error} />
      ) : !list.data.items.length ? (
        <EmptyState text={t('dedupe.empty')} />
      ) : (
        <ul className={styles.list}>
          {list.data.items.map((c) => (
            <Candidate key={`${c.id}-${c.version}`} candidate={c} action={action} />
          ))}
        </ul>
      )}
    </section>
  )
}

function RecordName({ type, id }: { type: Entity; id: string }) {
  const t = useT()
  const api = useApi()
  const record = useQuery({ queryKey: [type, id], queryFn: () => api.get<Account | Contact | Lead>(`/v1/${PATH[type]}/${id}`), retry: false })
  const r = record.data
  const label = !r ? t('privacy.record', { type }) : 'name' in r && type === 'account' ? (r as Account).name : contactName(r as Contact, t)
  return <Link to={`/${PATH[type]}/${id}`}>{label}</Link>
}

function Candidate({ candidate, action }: { candidate: DedupeCandidate; action: string }) {
  const t = useT()
  const api = useApi()
  const queryClient = useQueryClient()
  const [survivor, setSurvivor] = useState<'candidate' | 'record'>('candidate')
  // Volba hodnot vlastních polí podle záznamu, jehož hodnota zůstane (ADR-205). Bez volby platí výchozí: přeživší si nechá
  // svou hodnotu a prázdná pole doplní ze sloučeného záznamu.
  const [customChoice, setCustomChoice] = useState<Record<string, 'candidate' | 'record'>>({})
  const key = useRef(crypto.randomUUID())
  const decide = useMutation({
    mutationFn: (body: DedupeDecision) => api.post<DedupeCandidate>(`/v1/dedupe/candidates/${candidate.id}/decision`, body, { idempotencyKey: key.current, ifMatch: candidate.version ?? 1 }),
    onSuccess: async () => {
      key.current = crypto.randomUUID()
      await queryClient.invalidateQueries({ queryKey: ['dedupe'] })
    },
  })
  const incoming = Object.entries(candidate.incoming ?? {}).filter(([, v]) => v !== null && v !== '')
  const title = t('dedupe.candidate_title', { type: candidate.entity_type, score: candidate.score })
  return (
    <li className={styles.card} aria-label={title}>
      <h2 className={styles.title}>{title}</h2>
      <div className={styles.compare}>
        <div>
          <h3>{t('dedupe.existing')}</h3>
          <RecordName type={candidate.entity_type} id={candidate.candidate_id} />
        </div>
        <div>
          <h3>{candidate.record_id ? t('dedupe.new_record') : t('dedupe.incoming')}</h3>
          {candidate.record_id ? <RecordName type={candidate.entity_type} id={candidate.record_id} /> : null}
          {incoming.length ? (
            <dl className={styles.incoming}>
              {incoming.map(([k, v]) => (
                <div key={k}>
                  <dt>{t('dedupe.field', { field: k })}</dt>
                  <dd>{String(v)}</dd>
                </div>
              ))}
            </dl>
          ) : null}
        </div>
      </div>
      <ProblemAlert error={decide.error} listErrors />
      {candidate.record_id && action === 'merge' ? (
        <MergeCustomFields entity={candidate.entity_type} candidateId={candidate.candidate_id} recordId={candidate.record_id} survivor={survivor} choice={customChoice} onChoice={setCustomChoice} />
      ) : null}
      {candidate.record_id && action === 'merge' ? (
        <RadioGroup className={ui.field} value={survivor} onChange={(v) => setSurvivor(v as 'candidate' | 'record')}>
          <Label>{t('dedupe.survivor')}</Label>
          <Radio value="candidate" className={ui.radio}>
            {t('dedupe.survivor_candidate')}
          </Radio>
          <Radio value="record" className={ui.radio}>
            {t('dedupe.survivor_record')}
          </Radio>
        </RadioGroup>
      ) : null}
      <div className={ui.rowActions}>
        <Button className={`${ui.button} ${ui.primary}`} isDisabled={decide.isPending} onPress={() => decide.mutate({ decision: 'accept', survivor: candidate.record_id ? survivor : 'candidate', ...(candidate.record_id && action === 'merge' ? customChoices(customChoice, survivor) : {}) })}>
          {t('dedupe.accept', { action })}
        </Button>
        <Button className={ui.button} isDisabled={decide.isPending} onPress={() => decide.mutate({ decision: 'reject', survivor: 'candidate' })}>
          {t('dedupe.reject')}
        </Button>
      </div>
    </li>
  )
}

// Volby z karty na tělo DedupeDecision: survivor nebo merged podle zvoleného přeživšího (ADR-205).
export function customChoices(choice: Record<string, 'candidate' | 'record'>, survivor: 'candidate' | 'record'): Pick<DedupeDecision, 'custom_fields'> {
  const entries = Object.entries(choice).map(([key, side]) => [key, side === survivor ? 'survivor' : 'merged'] as const)
  return entries.length ? { custom_fields: Object.fromEntries(entries) } : {}
}

// Vlastní pole obou záznamů vedle sebe (ADR-205). Pole s hodnotou jen u jednoho záznamu přeživší převezme, u polí s hodnotou
// u obou rozhodující vybere, čí hodnota zůstane. Hodnota pole s osobním údajem se v kartě shody neukazuje, stačí vyplněno.
function MergeCustomFields({ entity, candidateId, recordId, survivor, choice, onChoice }: { entity: Entity; candidateId: string; recordId: string; survivor: 'candidate' | 'record'; choice: Record<string, 'candidate' | 'record'>; onChoice(c: Record<string, 'candidate' | 'record'>): void }) {
  const i18n = useI18n()
  const { t } = i18n
  const api = useApi()
  const schema = useCustomFieldSchema(entity)
  const { users } = useUsers()
  const load = (id: string) => ({ queryKey: [entity, id], queryFn: () => api.get<Account | Contact | Lead>(`/v1/${PATH[entity]}/${id}`), retry: false })
  const a = useQuery(load(candidateId))
  const b = useQuery(load(recordId))
  const values = { candidate: (a.data?.custom ?? {}) as CustomValues, record: (b.data?.custom ?? {}) as CustomValues }
  const fields = (schema.data?.fields ?? []).filter((f) => values.candidate[f.key] !== undefined || values.record[f.key] !== undefined)
  if (!fields.length) return null
  const show = (f: CustomField, v: CustomValue | undefined) => {
    if (v === undefined || v === null) return t('dedupe.custom_empty')
    if (f.personal || f.type === 'record') return t('dedupe.custom_filled')
    if (f.type === 'user') return users.find((u) => u.id === v)?.display_name ?? t('dedupe.custom_filled')
    return displayValue(f, v, i18n)
  }
  const other = survivor === 'candidate' ? 'record' : 'candidate'
  return (
    <section className={styles.custom} aria-labelledby={`merge-custom-${candidateId}-${recordId}`}>
      <h3 id={`merge-custom-${candidateId}-${recordId}`}>{t('dedupe.custom_title')}</h3>
      <p className={ui.hint}>{t('dedupe.custom_hint')}</p>
      <ul className={styles.customList}>
        {fields.map((f) => {
          const label = localized(f.label, f.label_translations, i18n.locale)
          const both = values.candidate[f.key] !== undefined && values.record[f.key] !== undefined
          const side = choice[f.key] ?? (values[survivor][f.key] !== undefined ? survivor : other)
          return (
            <li key={f.key}>
              {both ? (
                <RadioGroup value={side} onChange={(v) => onChoice({ ...choice, [f.key]: v as 'candidate' | 'record' })} className={ui.field}>
                  <Label>{t('dedupe.custom_choose', { field: label })}</Label>
                  <Radio value="candidate" className={ui.radio}>
                    {t('dedupe.custom_value_of', { side: 'candidate', value: show(f, values.candidate[f.key]) })}
                  </Radio>
                  <Radio value="record" className={ui.radio}>
                    {t('dedupe.custom_value_of', { side: 'record', value: show(f, values.record[f.key]) })}
                  </Radio>
                </RadioGroup>
              ) : (
                <p className={styles.customRow}>
                  <span>{label}</span>
                  <span>{t('dedupe.custom_kept', { value: show(f, values.candidate[f.key] ?? values.record[f.key]) })}</span>
                </p>
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
