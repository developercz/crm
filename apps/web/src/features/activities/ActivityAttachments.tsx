import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Button, FileTrigger } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import type { Activity, Attachment } from '../../api/types'
import { usePaged } from '../../api/hooks'
import { useT } from '../../i18n/I18n'
import { ProblemAlert } from '../../components/ProblemAlert'
import ui from '../../components/ui.module.css'
import { MAX_BYTES, uploadAttachment } from '../attachments/upload'
import { AudioPlayer, UploadProblem, isAudio, useAttachmentDownload, useFileSize } from '../attachments/shared'
import styles from './Timeline.module.css'

// Přílohy aktivity v časové ose (ADR-51). Seznam se načte jen u aktivity, která podle attachment_count přílohy má,
// takže časová osa neposílá požadavek za každou aktivitu (ADR-163). Stažení jde přes předpodepsanou URL s auditem (ADR-106).
// canAttach nabídne přiložení dalšího souboru, například po nezdařeném nahrání při zápisu poznámky.
export function ActivityAttachments({ activity, canAttach }: { activity: Activity; canAttach: boolean }) {
  const t = useT()
  const api = useApi()
  const queryClient = useQueryClient()
  const size = useFileSize()
  const download = useAttachmentDownload()
  const [tooLarge, setTooLarge] = useState(false)
  const count = activity.attachment_count ?? 0
  const list = usePaged<Attachment>(['attachments', 'activity', activity.id], '/v1/attachments', { parent_type: 'activity', parent_id: activity.id }, count > 0)
  const upload = useMutation({
    mutationFn: (file: File) => uploadAttachment(api, file, { parent_type: 'activity', parent_id: activity.id }),
    onSuccess: async () => {
      for (const k of [['attachments', 'activity', activity.id], ['activities']]) await queryClient.invalidateQueries({ queryKey: k })
    },
  })
  const pick = (files: FileList | null) => {
    const file = files?.[0]
    if (!file) return
    setTooLarge(file.size > MAX_BYTES)
    if (file.size <= MAX_BYTES) upload.mutate(file)
  }
  if (!count && !canAttach) return null
  const label = t('activities.attachments_of', { subject: activity.subject || t('activities.kind', { kind: activity.kind }) })
  return (
    <div className={styles.attachments}>
      {count > 0 ? (
        list.isPending ? (
          <p className={styles.meta}>{t('common.loading')}</p>
        ) : (
          <ul className={styles.files} aria-label={label}>
            {list.items.map((a) => (
              <li key={a.id}>
                <Button className={styles.file} onPress={() => download.start(a)} aria-label={t('attachments.download_named', { name: a.filename })}>
                  <span aria-hidden="true">⎙</span> <span className={styles.fileName}>{a.filename}</span>
                </Button>
                <span className={styles.meta}> {size(a.size_bytes)}</span>
                {isAudio(a) ? <AudioPlayer attachment={a} /> : null}
              </li>
            ))}
          </ul>
        )
      ) : null}
      {canAttach ? (
        <FileTrigger onSelect={pick}>
          <Button className={styles.attach} isDisabled={upload.isPending} aria-label={t('activities.attach_named', { subject: activity.subject || t('activities.kind', { kind: activity.kind }) })}>
            {upload.isPending ? t('attachments.uploading') : t('activities.attach')}
          </Button>
        </FileTrigger>
      ) : null}
      <p role="status" className="visually-hidden">
        {upload.isPending ? t('attachments.uploading') : upload.isSuccess ? t('attachments.uploaded', { name: upload.data.filename }) : ''}
      </p>
      {tooLarge ? <p role="alert" className={ui.alert}>{t('attachments.too_large')}</p> : null}
      {upload.error ? <UploadProblem error={upload.error} /> : <ProblemAlert error={download.error ?? list.error} />}
    </div>
  )
}
