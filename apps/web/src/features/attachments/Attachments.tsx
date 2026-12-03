import { useRef, useState } from 'react'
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
import { ConflictAlert } from '../../components/ConflictAlert'
import { ApiError } from '../../api/client'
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
  // Archivace nese revizi z okamžiku, kdy uživatel otevřel potvrzení. Změnu jiného uživatele pak API odmítne 412 (UX 9).
  const [archiving, setArchiving] = useState<{ attachment: Attachment; etag: number } | null>(null)
  const archiveKey = useRef(crypto.randomUUID())
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['attachments', parentType, parentId] })
  const upload = useMutation({
    mutationFn: ({ file, documentId }: { file: File; documentId?: string }) => uploadAttachment(api, file, { parent_type: parentType, parent_id: parentId, ...(documentId ? { document_id: documentId } : {}) }),
    onSuccess: refresh,
  })
  // Okno pro stažení se otevře hned při kliknutí, jinak by ho prohlížeč po čekání na API zablokoval jako nevyžádané.
  // Předpodepsaná URL má krátkou platnost, proto se vydá až teď a okno se na ni přesměruje (ADR-106).
  const download = useMutation({
    mutationFn: ({ attachment }: { attachment: Attachment; target: Window | null }) => api.versioned<AttachmentDownload>('POST', `/v1/attachments/${attachment.id}/download`),
    onSuccess: (r, { target }) => {
      if (target) target.location.href = r.body.download_url
      else window.location.assign(r.body.download_url)
    },
    onError: (_e, { target }) => target?.close(),
  })
  const startDownload = (attachment: Attachment) => {
    const target = window.open('', '_blank')
    if (target) target.opener = null
    download.mutate({ attachment, target })
  }
  const openArchive = useMutation({
    mutationFn: (a: Attachment) => api.versioned<Attachment>('GET', `/v1/attachments/${a.id}`),
    onSuccess: (r, a) => setArchiving({ attachment: a, etag: r.etag ?? 1 }),
  })
  const archive = useMutation({
    mutationFn: ({ attachment, etag }: { attachment: Attachment; etag: number }) =>
      api.versioned<Attachment>('POST', `/v1/attachments/${attachment.id}/archive`, { idempotencyKey: archiveKey.current, ifMatch: etag }),
    onSuccess: async () => {
      archiveKey.current = crypto.randomUUID()
      setArchiving(null)
      await refresh()
    },
  })
  const archiveConflict = archive.error instanceof ApiError && archive.error.status === 412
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
      <ProblemAlert error={upload.error ?? download.error ?? openArchive.error ?? list.error} />
      {archiveConflict ? (
        <ConflictAlert
          onReload={() => {
            archive.reset()
            setArchiving(null)
            void refresh()
          }}
        />
      ) : null}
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
                    <Button className={ui.button} onPress={() => startDownload(a)} aria-label={t('attachments.download_named', { name: a.filename })}>
                      {t('attachments.download')}
                    </Button>
                    {canWrite ? (
                      <>
                        <FileTrigger onSelect={(f) => pick(f, a.document_id)}>
                          <Button className={ui.button} isDisabled={upload.isPending} aria-label={t('attachments.new_version_named', { name: a.filename })}>
                            {t('attachments.new_version')}
                          </Button>
                        </FileTrigger>
                        <Button className={ui.button} onPress={() => openArchive.mutate(a)} aria-label={t('attachments.archive_named', { name: a.filename })}>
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
        isOpen={!!archiving && !archiveConflict}
        onOpenChange={(o) => {
          if (!o) setArchiving(null)
          archive.reset()
        }}
        title={t('attachments.archive_title')}
        text={t('attachments.archive_text', { name: archiving?.attachment.filename ?? '' })}
        action={t('attachments.archive')}
        pending={archive.isPending}
        error={archive.error}
        onConfirm={() => archiving && archive.mutate(archiving)}
      />
    </section>
  )
}
