import { useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Button, Dialog, Form, Heading, Label, ListBox, ListBoxItem, Modal, ModalOverlay, Popover, Select, SelectValue } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { ProcessInstance, ProcessStart } from '../../api/types'
import { useUsers } from '../../api/hooks'
import { useT } from '../../i18n/I18n'
import { ProblemAlert } from '../../components/ProblemAlert'
import ui from '../../components/ui.module.css'

type Startable = 'presales' | 'discount_approval'
const AUTO = 'auto'

// Spuštění podprocesu z obchodu nebo leadu (UX 6). Schválení slevy jen na obchodu. Řešitelem předprodeje nesmí být
// vlastník záznamu (ADR-97), proto ho výběr nenabízí. Bez výběru určí řešitele pravidlo definice.
// Právní kontrola potřebuje verzi smlouvy z příloh a spouští se s nimi.
export function StartProcessDialog({ parentType, parentId, ownerId, isOpen, onOpenChange }: { parentType: 'deal' | 'lead'; parentId: string; ownerId: string | null | undefined; isOpen: boolean; onOpenChange(open: boolean): void }) {
  const t = useT()
  const api = useApi()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { users } = useUsers()
  const types: Startable[] = parentType === 'deal' ? ['presales', 'discount_approval'] : ['presales']
  const [type, setType] = useState<Startable>('presales')
  const [assignee, setAssignee] = useState<string>(AUTO)
  const [notRequired, setNotRequired] = useState(false)
  const idempotencyKey = useRef(crypto.randomUUID())
  const start = useMutation({
    mutationFn: (body: ProcessStart) => api.post<ProcessInstance>('/v1/processes', body, { idempotencyKey: idempotencyKey.current }),
    onSuccess: async (p) => {
      idempotencyKey.current = crypto.randomUUID()
      await queryClient.invalidateQueries({ queryKey: ['processes'] })
      onOpenChange(false)
      navigate(`/processes/${p.id}`)
    },
    onError: (e) => {
      idempotencyKey.current = crypto.randomUUID()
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
              start.mutate({ type, parent_type: parentType, parent_id: parentId, ...(type === 'presales' && assignee !== AUTO ? { assignee_id: assignee } : {}) })
            }}
          >
            {notRequired ? (
              <p role="status" className={ui.hint}>
                {t('processes.approval_not_required')}
              </p>
            ) : (
              <ProblemAlert error={start.error} listErrors />
            )}
            <Select className={ui.field} selectedKey={type} onSelectionChange={(k) => setType(k as Startable)}>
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
            {type === 'presales' ? (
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
                    {users
                      .filter((u) => u.id !== ownerId)
                      .map((u) => (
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
              <Button type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={start.isPending}>
                {t('processes.start')}
              </Button>
            </div>
          </Form>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}
