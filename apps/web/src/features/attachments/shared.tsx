import { useEffect, useRef, useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { Button } from 'react-aria-components'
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

// Zvuková příloha, například hlasová poznámka (ADR-169). Druh přílohy kontrakt nemá, rozhoduje mime.
export const isAudio = (a: Pick<Attachment, 'mime'>) => a.mime.startsWith('audio/')

// Přehrávač zvukové přílohy (ADR-169). Adresu si vyžádá až po stisku Přehrát, takže každé přehrání je vydání URL
// s auditem (ADR-106). URL platí 5 minut, po vypršení přehrávač ohlásí chybu a nabídne Přehrát znovu.
// Formát, který prohlížeč nepřehraje (například WebM ve starším Safari), jde stáhnout.
export function AudioPlayer({ attachment }: { attachment: Attachment }) {
  const t = useT()
  const api = useApi()
  const [src, setSrc] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const audio = useRef<HTMLAudioElement>(null)
  const playable = typeof document === 'undefined' || document.createElement('audio').canPlayType(attachment.mime) !== ''
  const url = useMutation({
    mutationFn: () => api.versioned<AttachmentDownload>('POST', `/v1/attachments/${attachment.id}/download`),
    onSuccess: (r) => {
      setFailed(false)
      setSrc(r.body.download_url)
    },
  })
  useEffect(() => {
    // Přehrání po stisku. Prohlížeč, který ho po čekání na API zablokuje, nechá ovládání přehrávače uživateli.
    if (src) audio.current?.play()?.catch(() => {})
  }, [src])
  if (!playable) return <p className={ui.hint}>{t('voice.not_playable')}</p>
  return (
    <div>
      {src ? (
        <audio
          ref={audio}
          controls
          src={src}
          aria-label={t('voice.player', { name: attachment.filename })}
          onError={() => {
            setSrc(null)
            setFailed(true)
          }}
        />
      ) : (
        <Button className={ui.button} onPress={() => url.mutate()} isDisabled={url.isPending} aria-label={t('voice.play_named', { name: attachment.filename })}>
          <span aria-hidden="true">▶</span> {failed ? t('voice.play_again') : t('voice.play')}
        </Button>
      )}
      {failed ? <p role="alert" className={ui.alert}>{t('voice.play_failed')}</p> : null}
      <ProblemAlert error={url.error} />
    </div>
  )
}
