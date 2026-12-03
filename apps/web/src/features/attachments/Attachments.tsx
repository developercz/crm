import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Button, Cell, Column, FileTrigger, Row, Table, TableBody, TableHeader } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import type { Attachment, AttachmentDownload, AttachmentInit } from '../../api/types'
import { usePaged, useUsers } from '../../api/hooks'
import { useI18n, useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { EmptyState } from '../../components/EmptyState'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { MAX_BYTES, uploadAttachment } from './upload'
import ui from '../../components/ui.module.css'

type Parent = { parentType: AttachmentInit['parent_type']; parentId: string }

// Přílohy záznamu (UX 6, ADR-51). Ukazuje nejnovější verzi každého dokumentu. Smlouvy jsou přílohy v CRM, DMS není.
// Nová verze vzniká nahráním k existujícímu dokumentu. Mazání není, jen archivace.
export function Attachments({ parentType, parentId, writable = true }: Parent & { writable?: boolean }) {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const { can } = useSession()
  const { nameOf, users } = useUsers()
  const queryClient = useQueryClient()
  const list = usePaged<Attachment>(['attachments', parentType, parentId], '/v1/attachments', { parent_type: parentType, parent_id: parentId })
  const [tooLarge, setTooLarge] = useState(false)
  const [archiving, setArchiving] = useState<Attachment | null>(null)
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['attachments', parentType, parentId] })
  const upload = useMutation({
    mutationFn: ({ file, documentId }: { file: File; documentId?: string }) => uploadAttachment(api, file, { parent_type: parentType, parent_id: parentId, ...(documentId ? { document_id: documentId } : {}) }),
    onSuccess: refresh,
  })
  const download = useMutation({
    mutationFn: (a: Attachment) => api.versioned<AttachmentDownload>('POST', `/v1/attachments/${a.id}/download`),
    // Předpodepsaná URL má krátkou platnost, otevře se hned (ADR-106).
    onSuccess: (r) => window.open(r.body.download_url, '_blank', 'noopener'),
  })
  const archive = useMutation({
    mutationFn: async (a: Attachment) => {
      const current = await api.versioned<Attachment>('GET', `/v1/attachments/${a.id}`)
      return api.versioned<Attachment>('POST', `/v1/attachments/${a.id}/archive`, { idempotencyKey: crypto.randomUUID(), ifMatch: current.etag ?? 1 })
    },
    onSuccess: async () => {
      setArchiving(null)
      await refresh()
    },
  })
  const pick = (files: FileList | null, documentId?: string) => {
    const file = files?.[0]
    if (!file) return
    setTooLarge(file.size > MAX_BYTES)
    if (file.size <= MAX_BYTES) upload.mutate({ file, ...(documentId ? { documentId } : {}) })
  }
  const canWrite = writable && can('crm:attachments:write')
  const size = (bytes: number) => new Intl.NumberFormat(i18n.locale, { style: 'unit', unit: bytes >= 1_048_576 ? 'megabyte' : 'kilobyte', maximumFractionDigits: 1 }).format(bytes >= 1_048_576 ? bytes / 1_048_576 : Math.max(1, bytes / 1024))

  return (
    <section aria-labelledby={`attachments-${parentId}`}>
      <div className={ui.toolbar}>
        <h2 id={`attachments-${parentId}`}>{t('attachments.title')}</h2>
        {canWrite ? (
          <FileTrigger onSelect={(f) => pick(f)}>
            <Button className={ui.button} isDisabled={upload.isPending}>
              {upload.isPending ? t('attachments.uploading') : t('attachments.upload')}
            </Button>
          </FileTrigger>
        ) : null}
      </div>
      {tooLarge ? <p role="alert" className={ui.alert}>{t('attachments.too_large')}</p> : null}
      <ProblemAlert error={upload.error ?? download.error ?? list.error} />
      {list.isPending ? (
        <Skeleton label={t('common.loading')} />
      ) : !list.items.length ? (
        <EmptyState text={t('attachments.empty')} />
      ) : (
        <Table aria-labelledby={`attachments-${parentId}`} className={ui.table}>
          <TableHeader>
            <Column isRowHeader>{t('attachments.field_name')}</Column>
            <Column>{t('attachments.field_version')}</Column>
            <Column>{t('attachments.field_size')}</Column>
            <Column>{t('attachments.field_uploaded')}</Column>
            <Column>{t('attachments.field_actions')}</Column>
          </TableHeader>
          <TableBody items={list.items} dependencies={[users, canWrite, upload.isPending]}>
            {(a) => (
              <Row id={a.id}>
                <Cell>
                  {a.filename}
                  {a.source === 'docusign' ? <span className={ui.badge}> {t('attachments.signed')}</span> : null}
                </Cell>
                <Cell>{t('attachments.version', { version: a.version })}</Cell>
                <Cell>{size(a.size_bytes)}</Cell>
                <Cell>{a.created_at ? `${i18n.date(a.created_at)} · ${nameOf(a.uploaded_by)}` : ''}</Cell>
                <Cell>
                  <div className={ui.rowActions}>
                    <Button className={ui.button} onPress={() => download.mutate(a)} aria-label={t('attachments.download_named', { name: a.filename })}>
                      {t('attachments.download')}
                    </Button>
                    {canWrite ? (
                      <>
                        <FileTrigger onSelect={(f) => pick(f, a.document_id)}>
                          <Button className={ui.button} isDisabled={upload.isPending} aria-label={t('attachments.new_version_named', { name: a.filename })}>
                            {t('attachments.new_version')}
                          </Button>
                        </FileTrigger>
                        <Button className={ui.button} onPress={() => setArchiving(a)} aria-label={t('attachments.archive_named', { name: a.filename })}>
                          {t('attachments.archive')}
                        </Button>
                      </>
                    ) : null}
                  </div>
                </Cell>
              </Row>
            )}
          </TableBody>
        </Table>
      )}
      <ConfirmDialog
        isOpen={!!archiving}
        onOpenChange={(o) => {
          if (!o) setArchiving(null)
          archive.reset()
        }}
        title={t('attachments.archive_title')}
        text={t('attachments.archive_text', { name: archiving?.filename ?? '' })}
        action={t('attachments.archive')}
        pending={archive.isPending}
        error={archive.error}
        onConfirm={() => archiving && archive.mutate(archiving)}
      />
    </section>
  )
}
