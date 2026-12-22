import { useMutation } from '@tanstack/react-query'
import { useApi } from '../../api/ApiContext'
import type { Attachment, AttachmentDownload } from '../../api/types'
import { useI18n, useT } from '../../i18n/I18n'
import { ProblemAlert } from '../../components/ProblemAlert'
import ui from '../../components/ui.module.css'
import { StorageUploadError } from './upload'

// Stažení přílohy (ADR-106). Okno se otevře hned při kliknutí, jinak by ho prohlížeč po čekání na API zablokoval
// jako nevyžádané. Předpodepsaná URL má krátkou platnost, proto se vydá až teď a okno se na ni přesměruje.
// Každé vydání URL API audituje.
export function useAttachmentDownload() {
  const api = useApi()
  const download = useMutation({
    mutationFn: ({ attachment }: { attachment: Attachment; target: Window | null }) => api.versioned<AttachmentDownload>('POST', `/v1/attachments/${attachment.id}/download`),
    onSuccess: (r, { target }) => {
      if (target) target.location.href = r.body.download_url
      else window.location.assign(r.body.download_url)
    },
    onError: (_e, { target }) => target?.close(),
  })
  const start = (attachment: Attachment) => {
    const target = window.open('', '_blank')
    if (target) target.opener = null
    download.mutate({ attachment, target })
  }
  return { start, error: download.error, isPending: download.isPending }
}

// Velikost souboru v kB nebo MB podle jazyka uživatele.
export function useFileSize() {
  const i18n = useI18n()
  return (bytes: number) =>
    new Intl.NumberFormat(i18n.locale, { style: 'unit', unit: bytes >= 1_048_576 ? 'megabyte' : 'kilobyte', maximumFractionDigits: 1 }).format(bytes >= 1_048_576 ? bytes / 1_048_576 : Math.max(1, bytes / 1024))
}

// Chyba nahrání. Odmítnutí úložištěm má vlastní text, chyby API (409 zámek, 412, 422 neshoda obsahu, 429, 503)
// ukáže ProblemAlert s přeloženým textem z API (UX 9).
export function UploadProblem({ error }: { error: unknown }) {
  const t = useT()
  if (error instanceof StorageUploadError) {
    const reason = error.status === 0 ? 'network' : error.status === 413 ? 'too_large' : 'rejected'
    return (
      <div role="alert" className={ui.alert}>
        <strong>{t('attachments.storage_failed', { reason })}</strong>
      </div>
    )
  }
  return <ProblemAlert error={error} />
}
