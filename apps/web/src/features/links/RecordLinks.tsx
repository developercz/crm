import { useRef, useState } from 'react'
import { Link } from 'react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, ComboBox, Dialog, FieldError, Form, Heading, Input, Label, ListBox, ListBoxItem, Modal, ModalOverlay, Popover, TextArea, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { RecordLink, SearchHit, SearchResults } from '../../api/types'
import { useI18n, useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { EmptyState } from '../../components/EmptyState'
import ui from '../../components/ui.module.css'
import { SubmitButton } from '../../components/SubmitButton'

type Entity = RecordLink['entity_type']
const PATH: Record<Entity, string> = { account: 'accounts', contact: 'contacts', lead: 'leads' }

// Vazby na příbuzné záznamy stejného typu, například pobočky firmy nebo osoba ve dvou rolích (ADR-79).
// Seznam vrací jen vazby, jejichž oba záznamy jsou v rozsahu dat uživatele. Vazba se neruší smazáním, ale s důvodem.
export function RecordLinks({ entity, recordId, writable = true }: { entity: Entity; recordId: string; writable?: boolean }) {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const { can } = useSession()
  const links = useQuery({ queryKey: ['record-links', entity, recordId], queryFn: () => api.get<{ items: RecordLink[] }>('/v1/record-links', { entity_type: entity, record_id: recordId }) })
  const [adding, setAdding] = useState(false)
  const [removing, setRemoving] = useState<RecordLink | null>(null)
  const manage = can('crm:dedupe:decide') && writable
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
                {manage ? (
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
      {removing ? <RemoveLinkDialog link={removing} onClose={() => setRemoving(null)} /> : null}
    </section>
  )
}

function RecordName({ entity, id }: { entity: Entity; id: string }) {
  const t = useT()
  const api = useApi()
  const r = useQuery({ queryKey: [entity, id], queryFn: () => api.get<{ name?: string; first_name?: string; last_name?: string }>(`/v1/${PATH[entity]}/${id}`), retry: false })
  const name = r.data ? (r.data.name ?? [r.data.first_name, r.data.last_name].filter(Boolean).join(' ')) : null
  return <>{name || t('privacy.record', { type: entity })}</>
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

function RemoveLinkDialog({ link, onClose }: { link: RecordLink; onClose(): void }) {
  const t = useT()
  const api = useApi()
  const queryClient = useQueryClient()
  const key = useRef(crypto.randomUUID())
  const remove = useMutation({
    mutationFn: (reason: string) => api.post<RecordLink>(`/v1/record-links/${link.id}/remove`, { reason }, { idempotencyKey: key.current, ifMatch: link.version }),
    onSuccess: async () => {
      key.current = crypto.randomUUID()
      await queryClient.invalidateQueries({ queryKey: ['record-links', link.entity_type] })
      onClose()
    },
  })
  return (
    <ModalOverlay className={ui.overlay} isOpen onOpenChange={(o) => !o && onClose()} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{t('links.remove_title')}</Heading>
          <Form
            onSubmit={(e) => {
              e.preventDefault()
              remove.mutate(String(new FormData(e.currentTarget).get('reason')).trim())
            }}
          >
            <ProblemAlert error={remove.error} listErrors />
            <p>{t('links.remove_text')}</p>
            <TextField name="reason" isRequired maxLength={500} className={ui.field} autoFocus>
              <Label>{t('settings.reason')}</Label>
              <TextArea rows={2} />
              <FieldError className={ui.fieldError} />
            </TextField>
            <div className={ui.actions}>
              <Button className={ui.button} slot="close">
                {t('common.cancel')}
              </Button>
              <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={remove.isPending}>
                {t('links.remove')}
              </SubmitButton>
            </div>
          </Form>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}
