import { useRef } from 'react'
import { useNavigate } from 'react-router'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Dialog, Heading, Modal, ModalOverlay } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import type { Contact, ContactCreate } from '../../api/types'
import { useT } from '../../i18n/I18n'
import { ContactForm } from './ContactForm'
import ui from '../../components/ui.module.css'

// Založení kontaktu z pohledu Kontakty nebo ze stránky firmy s firmou předvyplněnou (UX 6.2).
export function CreateContactDialog({ isOpen, onOpenChange, accountId }: { isOpen: boolean; onOpenChange(open: boolean): void; accountId?: string }) {
  const t = useT()
  const api = useApi()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  // Jeden klíč na jeden pokus o založení (UX 9).
  const idempotencyKey = useRef(crypto.randomUUID())
  const create = useMutation({
    mutationFn: (body: ContactCreate) => api.post<Contact>('/v1/contacts', body, { idempotencyKey: idempotencyKey.current }),
    onSuccess: async (contact) => {
      idempotencyKey.current = crypto.randomUUID()
      await queryClient.invalidateQueries({ queryKey: ['contacts'] })
      onOpenChange(false)
      navigate(`/contacts/${contact.id}`)
    },
    onError: () => {
      idempotencyKey.current = crypto.randomUUID()
    },
  })
  return (
    <ModalOverlay className={ui.overlay} isOpen={isOpen} onOpenChange={onOpenChange} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{t('contacts.create_title')}</Heading>
          <ContactForm
            {...(accountId ? { fixedAccountId: accountId } : {})}
            pending={create.isPending}
            error={create.error}
            submitLabel={t('contacts.create_submit')}
            onCancel={() => onOpenChange(false)}
            onCreate={(body) => create.mutate(body)}
          />
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}
