import { useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Dialog, Form, Heading, Label, ListBox, ListBoxItem, Modal, ModalOverlay, Popover, Select, SelectValue } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { Attachment, Page, ProcessDefinition, ProcessInstance, ProcessStart } from '../../api/types'
import { useUsers } from '../../api/hooks'
import { useT } from '../../i18n/I18n'
import { ProblemAlert } from '../../components/ProblemAlert'
import ui from '../../components/ui.module.css'
import { SubmitButton } from '../../components/SubmitButton'
import { resolverCandidates } from './resolvers'

type Startable = 'presales' | 'discount_approval' | 'legal_review'
const AUTO = 'auto'

// Spuštění podprocesu z obchodu nebo leadu (UX 6). Schválení slevy jen na obchodu. Řešitelem předprodeje nesmí být
// vlastník záznamu (ADR-97), proto ho výběr nenabízí. Výběr nabízí jen uživatele s rolí povolenou pro první fázi
// definice (ADR-175). Bez výběru určí řešitele pravidlo definice.
// Právní kontrola posuzuje konkrétní verzi smlouvy z příloh obchodu (ADR-51, ADR-80).
export function StartProcessDialog({ parentType, parentId, ownerId, isOpen, onOpenChange }: { parentType: 'deal' | 'lead'; parentId: string; ownerId: string | null | undefined; isOpen: boolean; onOpenChange(open: boolean): void }) {
  const t = useT()
  const api = useApi()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { users } = useUsers()
  const types: Startable[] = parentType === 'deal' ? ['presales', 'discount_approval', 'legal_review'] : ['presales']
  const [type, setType] = useState<Startable>('presales')
  const [assignee, setAssignee] = useState<string>(AUTO)
  const [notRequired, setNotRequired] = useState(false)
  const [contract, setContract] = useState<string | null>(null)
  const definitions = useQuery({ queryKey: ['process-definitions'], enabled: isOpen, queryFn: () => api.get<{ items: ProcessDefinition[] }>('/v1/process-definitions') })
  const definition = definitions.data?.items.find((d) => d.type === type)
  const firstStage = definition ? [...definition.stages].sort((a, b) => a.order - b.order)[0] : undefined
  const candidates = resolverCandidates(users, definition, firstStage, new Set(ownerId ? [ownerId] : []))
  const attachments = useQuery({
    queryKey: ['attachments', parentType, parentId, 'contracts'],
    enabled: isOpen && type === 'legal_review',
    queryFn: () => api.get<Page<Attachment>>('/v1/attachments', { parent_type: parentType, parent_id: parentId, limit: 50 }),
  })
  const contracts = (attachments.data?.items ?? []).filter((a) => a.status === 'available')
  const idempotencyKey = useRef(crypto.randomUUID())
  const start = useMutation({
    mutationFn: (body: ProcessStart) => api.post<ProcessInstance>('/v1/processes', body, { idempotencyKey: idempotencyKey.current }),
    onSuccess: async (p) => {
      idempotencyKey.current = crypto.randomUUID()
      await queryClient.invalidateQueries({ queryKey: ['processes'] })
      // Nový podproces mění stav bran obchodu z chybí na běží (ADR-119).
      if (parentType === 'deal') await queryClient.invalidateQueries({ queryKey: ['deal-gates', parentId] })
      onOpenChange(false)
      navigate(`/processes/${p.id}`)
    },
    onError: (e) => {
      // Obchod schválení nevyžaduje a brána je přesto splněná (ADR-72). Není to chyba uživatele.
      setNotRequired(e instanceof ApiError && e.slug === 'approval-not-required')
    },
  })
  const close = (open: boolean) => {
    onOpenChange(open)
    if (!open) {
      start.reset()
      setNotRequired(false)
    }
  }
  return (
    <ModalOverlay className={ui.overlay} isOpen={isOpen} onOpenChange={close} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{t('processes.start_title')}</Heading>
          <Form
            onSubmit={(e) => {
              e.preventDefault()
              setNotRequired(false)
              start.mutate({
                type,
                parent_type: parentType,
                parent_id: parentId,
                ...(type !== 'discount_approval' && assignee !== AUTO ? { assignee_id: assignee } : {}),
                ...(type === 'legal_review' && contract ? { attachment_id: contract } : {}),
              })
            }}
          >
            {notRequired ? (
              <p role="status" className={ui.hint}>
                {t('processes.approval_not_required')}
              </p>
            ) : (
              <ProblemAlert error={start.error} listErrors />
            )}
            <Select
              className={ui.field}
              selectedKey={type}
              onSelectionChange={(k) => {
                // Řešitel vybraný pro jiný typ nemusí mít roli povolenou pro nový typ.
                setType(k as Startable)
                setAssignee(AUTO)
              }}
            >
              <Label>{t('work.field_type')}</Label>
              <Button>
                <SelectValue />
              </Button>
              <Popover className={ui.popover}>
                <ListBox className={ui.listBox}>
                  {types.map((x) => (
                    <ListBoxItem key={x} id={x} className={ui.option}>
                      {t('processes.type', { type: x })}
                    </ListBoxItem>
                  ))}
                </ListBox>
              </Popover>
            </Select>
            {type === 'legal_review' ? (
              contracts.length || attachments.isPending ? (
                <Select className={ui.field} isRequired selectedKey={contract} onSelectionChange={(k) => setContract(k === null ? null : String(k))}>
                  <Label>{t('processes.field_contract')}</Label>
                  <Button>
                    <SelectValue />
                  </Button>
                  <Popover className={ui.popover}>
                    <ListBox className={ui.listBox}>
                      {contracts.map((a) => (
                        <ListBoxItem key={a.id} id={a.id} className={ui.option}>
                          {`${a.filename} · ${t('attachments.version', { version: a.version })}`}
                        </ListBoxItem>
                      ))}
                    </ListBox>
                  </Popover>
                </Select>
              ) : (
                <p className={ui.hint}>{t('processes.no_contract')}</p>
              )
            ) : null}
            {type !== 'discount_approval' ? (
              <Select className={ui.field} selectedKey={assignee} onSelectionChange={(k) => setAssignee(String(k))}>
                <Label>{t('processes.field_assignee_start')}</Label>
                <Button>
                  <SelectValue />
                </Button>
                <Popover className={ui.popover}>
                  <ListBox className={ui.listBox}>
                    <ListBoxItem id={AUTO} className={ui.option}>
                      {t('processes.assignee_by_rule')}
                    </ListBoxItem>
                    {candidates.map((u) => (
                      <ListBoxItem key={u.id} id={u.id} className={ui.option}>
                        {u.display_name}
                      </ListBoxItem>
                    ))}
                  </ListBox>
                </Popover>
              </Select>
            ) : (
              <p className={ui.hint}>{t('processes.approval_start_hint')}</p>
            )}
            <div className={ui.actions}>
              <Button className={ui.button} slot="close">
                {t('common.cancel')}
              </Button>
              <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={start.isPending || (type === 'legal_review' && !contract)}>
                {t('processes.start')}
              </SubmitButton>
            </div>
          </Form>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}
