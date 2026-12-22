import { useRef, useState } from 'react'
import { Link } from 'react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, ComboBox, Dialog, FieldError, Form, Heading, Input, Label, ListBox, ListBoxItem, Modal, ModalOverlay, Popover, Select, SelectValue, TextArea, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { RecordLink, RecordLinkRemove, SearchHit, SearchResults } from '../../api/types'
import { useI18n, useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { EmptyState } from '../../components/EmptyState'
import ui from '../../components/ui.module.css'
import { SubmitButton } from '../../components/SubmitButton'

type Entity = RecordLink['entity_type']
const PATH: Record<Entity, string> = { account: 'accounts', contact: 'contacts', lead: 'leads' }
type ReasonCode = NonNullable<RecordLinkRemove['reason_code']>
const REASON_CODES: ReasonCode[] = ['not_related', 'created_by_mistake', 'relationship_ended']
type LinkedRecord = { name?: string; first_name?: string; last_name?: string; erasure_pending?: boolean; anonymized_at?: string | null }

// Vazby na příbuzné záznamy stejného typu, například pobočky firmy nebo osoba ve dvou rolích (ADR-79).
// Seznam vrací jen vazby, jejichž oba záznamy jsou v rozsahu dat uživatele. Vazba se neruší smazáním, ale s důvodem.
// writable povoluje novou vazbu. Zamčený nebo anonymizovaný záznam (restricted) novou vazbu nedostane, ale jeho vazbu jde
// zrušit bez volného textu, jen s kódem důvodu (ADR-171).
export function RecordLinks({ entity, recordId, writable = true, restricted = false }: { entity: Entity; recordId: string; writable?: boolean; restricted?: boolean }) {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const { can } = useSession()
  const links = useQuery({ queryKey: ['record-links', entity, recordId], queryFn: () => api.get<{ items: RecordLink[] }>('/v1/record-links', { entity_type: entity, record_id: recordId }) })
  const [adding, setAdding] = useState(false)
  const [removing, setRemoving] = useState<RecordLink | null>(null)
  const decide = can('crm:dedupe:decide')
  const manage = decide && writable
  const items = (links.data?.items ?? []).filter((l) => l.status === 'active')
  return (
    <section aria-labelledby={`links-${recordId}`}>
      <div className={ui.toolbar}>
        <h2 id={`links-${recordId}`}>{t('links.title')}</h2>
        {manage ? (
          <Button className={ui.button} onPress={() => setAdding(true)}>
            {t('links.add')}
          </Button>
        ) : null}
      </div>
      {links.isPending ? (
        <Skeleton label={t('common.loading')} />
      ) : links.error ? (
        <ProblemAlert error={links.error} />
      ) : !items.length ? (
        <EmptyState text={t('links.empty')} />
      ) : (
        <ul>
          {items.map((l) => {
            const other = l.record_ids.find((id) => id !== recordId) ?? l.record_ids[0]!
            return (
              <li key={l.id}>
                <Link to={`/${PATH[entity]}/${other}`}>
                  <RecordName entity={entity} id={other} />
                </Link>
                <span className={ui.hint}> · {t('links.source', { source: l.source })} · {i18n.date(l.created_at)}</span>{' '}
                {decide ? (
                  <Button className={ui.button} onPress={() => setRemoving(l)}>
                    {t('links.remove')}
                  </Button>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
      {adding ? <AddLinkDialog entity={entity} recordId={recordId} onClose={() => setAdding(false)} /> : null}
      {removing ? <RemoveLinkDialog link={removing} restricted={restricted} onClose={() => setRemoving(null)} /> : null}
    </section>
  )
}

function RecordName({ entity, id }: { entity: Entity; id: string }) {
  const t = useT()
  const r = useLinkedRecord(entity, id)
  const name = r.data ? (r.data.name ?? [r.data.first_name, r.data.last_name].filter(Boolean).join(' ')) : null
  return <>{name || t('privacy.record', { type: entity })}</>
}

function useLinkedRecord(entity: Entity, id: string) {
  const api = useApi()
  return useQuery({ queryKey: [entity, id], queryFn: () => api.get<LinkedRecord>(`/v1/${PATH[entity]}/${id}`), retry: false })
}

function AddLinkDialog({ entity, recordId, onClose }: { entity: Entity; recordId: string; onClose(): void }) {
  const t = useT()
  const api = useApi()
  const queryClient = useQueryClient()
  const [text, setText] = useState('')
  const [target, setTarget] = useState<string | null>(null)
  const term = text.trim()
  // Hledání stejného typu záznamů přes globální hledání v rozsahu dat uživatele (ADR-112).
  const found = useQuery({ queryKey: ['link-picker', entity, term], enabled: term.length >= 2, queryFn: () => api.get<SearchResults>('/v1/search', { q: term, type: entity, limit: 20 }) })
  const hits: SearchHit[] = (found.data?.groups ?? []).flatMap((g) => g.items).filter((h) => h.id !== recordId)
  const key = useRef(crypto.randomUUID())
  const save = useMutation({
    mutationFn: (other: string) => api.post<RecordLink>('/v1/record-links', { entity_type: entity, record_ids: [recordId, other] }, { idempotencyKey: key.current }),
    onSuccess: async () => {
      key.current = crypto.randomUUID()
      await queryClient.invalidateQueries({ queryKey: ['record-links', entity] })
      onClose()
    },
  })
  return (
    <ModalOverlay className={ui.overlay} isOpen onOpenChange={(o) => !o && onClose()} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{t('links.add_title')}</Heading>
          <Form
            validationErrors={save.error instanceof ApiError && save.error.status === 422 ? save.error.fieldErrors() : {}}
            onSubmit={(e) => {
              e.preventDefault()
              if (target) save.mutate(target)
            }}
          >
            <ProblemAlert error={save.error} listErrors />
            <ComboBox
              isRequired
              className={ui.field}
              items={hits}
              inputValue={text}
              onInputChange={setText}
              selectedKey={target}
              onSelectionChange={(k) => setTarget(k === null ? null : String(k))}
              menuTrigger="input"
              allowsEmptyCollection
            >
              <Label>{t('links.record', { type: entity })}</Label>
              <Input />
              <FieldError className={ui.fieldError} />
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
            <p className={ui.hint}>{t('links.add_hint')}</p>
            <div className={ui.actions}>
              <Button className={ui.button} slot="close">
                {t('common.cancel')}
              </Button>
              <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={save.isPending || !target}>
                {t('links.add')}
              </SubmitButton>
            </div>
          </Form>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}

// Důvod zrušení je kód z číselníku, volný text, nebo obojí. Se záznamem zamčeným žádostí o výmaz nebo anonymizovaným
// se volný text nenabízí, protože by k subjektu připojil nové údaje, a kód je nepovinný (ADR-171).
function RemoveLinkDialog({ link, restricted, onClose }: { link: RecordLink; restricted: boolean; onClose(): void }) {
  const t = useT()
  const api = useApi()
  const queryClient = useQueryClient()
  const key = useRef(crypto.randomUUID())
  const [code, setCode] = useState<ReasonCode | null>(null)
  const [note, setNote] = useState('')
  const a = useLinkedRecord(link.entity_type, link.record_ids[0]!)
  const b = useLinkedRecord(link.entity_type, link.record_ids[1]!)
  const subjectRestricted = restricted || [a.data, b.data].some((r) => !!r?.erasure_pending || !!r?.anonymized_at)
  const remove = useMutation({
    mutationFn: (body: RecordLinkRemove) => api.post<RecordLink>(`/v1/record-links/${link.id}/remove`, body, { idempotencyKey: key.current, ifMatch: link.version }),
    onSuccess: async () => {
      key.current = crypto.randomUUID()
      await queryClient.invalidateQueries({ queryKey: ['record-links', link.entity_type] })
      onClose()
    },
  })
  const reason = subjectRestricted ? '' : note.trim()
  const ready = subjectRestricted || !!code || !!reason
  return (
    <ModalOverlay className={ui.overlay} isOpen onOpenChange={(o) => !o && onClose()} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{t('links.remove_title')}</Heading>
          <Form
            onSubmit={(e) => {
              e.preventDefault()
              if (ready) remove.mutate({ ...(code ? { reason_code: code } : {}), ...(reason ? { reason } : {}) })
            }}
          >
            <ProblemAlert error={remove.error} listErrors />
            <p>{t('links.remove_text')}</p>
            <Select name="reason_code" selectedKey={code} onSelectionChange={(k) => setCode(k === null ? null : (String(k) as ReasonCode))} className={ui.field}>
              <Label>{t('links.reason_code')}</Label>
              <Button>
                <SelectValue />
              </Button>
              <Popover className={ui.popover}>
                <ListBox className={ui.listBox}>
                  {REASON_CODES.map((c) => (
                    <ListBoxItem key={c} id={c} className={ui.option}>
                      {t('links.reason_code_value', { code: c })}
                    </ListBoxItem>
                  ))}
                </ListBox>
              </Popover>
            </Select>
            {subjectRestricted ? (
              <p className={ui.hint}>{t('links.remove_restricted_hint')}</p>
            ) : (
              <TextField name="reason" value={note} onChange={setNote} maxLength={500} className={ui.field}>
                <Label>{t('settings.reason')}</Label>
                <TextArea rows={2} />
                <FieldError className={ui.fieldError} />
              </TextField>
            )}
            {!ready ? <p className={ui.hint}>{t('links.remove_reason_required')}</p> : null}
            <div className={ui.actions}>
              <Button className={ui.button} slot="close">
                {t('common.cancel')}
              </Button>
              <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={remove.isPending || !ready}>
                {t('links.remove')}
              </SubmitButton>
            </div>
          </Form>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}
