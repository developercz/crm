import { useRef } from 'react'
import { useNavigate } from 'react-router'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Dialog, Heading, Modal, ModalOverlay } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import type { Lead, LeadCreate } from '../../api/types'
import { useT } from '../../i18n/I18n'
import { LeadForm } from './LeadForm'
import ui from '../../components/ui.module.css'

// Možné duplicity jsou leady v rozsahu dat uživatele, shody mimo rozsah jdou jen do fronty deduplikace (ADR-83).
export type CreatedLeadState = { duplicateIds: string[] }

// Založení leadu. Možné duplicity v rozsahu dat uživatele ukáže stránka leadu hned po založení (UX 6.3, ADR-83).
export function CreateLeadDialog({ isOpen, onOpenChange }: { isOpen: boolean; onOpenChange(open: boolean): void }) {
  const t = useT()
  const api = useApi()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const idempotencyKey = useRef(crypto.randomUUID())
  const create = useMutation({
    mutationFn: (body: LeadCreate) => api.post<{ lead: Lead; duplicate_candidate_ids?: string[] }>('/v1/leads', body, { idempotencyKey: idempotencyKey.current }),
    onSuccess: async ({ lead, duplicate_candidate_ids }) => {
      idempotencyKey.current = crypto.randomUUID()
      await queryClient.invalidateQueries({ queryKey: ['leads'] })
      onOpenChange(false)
      const state: CreatedLeadState = { duplicateIds: duplicate_candidate_ids ?? [] }
      navigate(`/leads/${lead.id}`, { state })
    },
  })
  return (
    <ModalOverlay className={ui.overlay} isOpen={isOpen} onOpenChange={onOpenChange} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{t('leads.create_title')}</Heading>
          <LeadForm pending={create.isPending} error={create.error} submitLabel={t('leads.create_submit')} onCancel={() => onOpenChange(false)} onCreate={(b) => create.mutate(b)} />
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}
