import { useEffect, useRef, useState } from 'react'
import { Button } from 'react-aria-components'
import { usePolicies } from '../../api/hooks'
import { useI18n, useT } from '../../i18n/I18n'
import ui from '../../components/ui.module.css'
import styles from './Timeline.module.css'

// Formáty nahrávky v pořadí podle ADR-169: WebM s Opus (Chromium, Firefox, Safari od 18.4), jinak MP4 (starší Safari).
export const VOICE_TYPES = ['audio/webm;codecs=opus', 'audio/mp4'] as const
const EXTENSIONS: Record<string, string> = { 'audio/webm': 'webm', 'audio/mp4': 'm4a' }

// Formát, který prohlížeč umí nahrát, nebo null, když hlasovou poznámku nahrát nejde.
export function voiceType(): string | null {
  if (typeof MediaRecorder === 'undefined' || !navigator.mediaDevices?.getUserMedia) return null
  return VOICE_TYPES.find((t) => MediaRecorder.isTypeSupported(t)) ?? null
}

// Délka ve tvaru m:ss.
export function duration(seconds: number) {
  const s = Math.max(0, Math.floor(seconds))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

type State =
  | { step: 'idle' }
  | { step: 'starting' }
  | { step: 'recording'; started: number }
  | { step: 'recorded'; blob: Blob; url: string; seconds: number; limited: boolean }
type Problem = 'denied' | 'no_device' | 'failed' | null

// Nahrání hlasové poznámky v prohlížeči (ADR-169). Mikrofon se zapne až na pokyn uživatele a uvolní se po zastavení,
// zahození i zavření dialogu. Nahrávka zůstává v prohlížeči, dokud ji uživatel nepřidá k poznámce. Nejdelší nahrávku
// určuje politika voice_note_max_seconds, po jejím uplynutí se nahrávání samo zastaví.
// Stav pro čtečky oznamuje role="status" jen při změně kroku, běžící čas je role="timer" bez hlášení každé sekundy.
// onPendingChange hlásí rozpracovanou nahrávku, aby dialog poznámku neuložil bez ní.
export function VoiceRecorder({ onUse, onPendingChange, disabled = false }: { onUse(file: File): void; onPendingChange?(pending: boolean): void; disabled?: boolean }) {
  const t = useT()
  const i18n = useI18n()
  const policies = usePolicies()
  const maxSeconds = Number(policies.data?.values.voice_note_max_seconds ?? policies.data?.defaults.voice_note_max_seconds ?? 0)
  const [type] = useState(voiceType)
  const [state, setState] = useState<State>({ step: 'idle' })
  const [problem, setProblem] = useState<Problem>(null)
  const [now, setNow] = useState(0)
  const recorder = useRef<MediaRecorder | null>(null)
  const stream = useRef<MediaStream | null>(null)
  const limitTimer = useRef<number | null>(null)
  const limited = useRef(false)
  const urlRef = useRef<string | null>(null)
  const stopButton = useRef<HTMLButtonElement>(null)
  const recordButton = useRef<HTMLButtonElement>(null)

  const release = () => {
    if (limitTimer.current !== null) window.clearTimeout(limitTimer.current)
    limitTimer.current = null
    stream.current?.getTracks().forEach((track) => track.stop())
    stream.current = null
  }
  const revoke = () => {
    if (urlRef.current) URL.revokeObjectURL(urlRef.current)
    urlRef.current = null
  }
  useEffect(
    () => () => {
      if (recorder.current && recorder.current.state !== 'inactive') {
        recorder.current.ondataavailable = null
        recorder.current.onstop = null
        recorder.current.stop()
      }
      release()
      revoke()
    },
    [],
  )
  useEffect(() => {
    if (state.step !== 'recording') return
    const id = window.setInterval(() => setNow(Date.now()), 250)
    return () => window.clearInterval(id)
  }, [state.step])
  useEffect(() => {
    if (state.step === 'recording') stopButton.current?.focus()
    onPendingChange?.(state.step !== 'idle')
  }, [state.step, onPendingChange])

  if (!type) return <p className={ui.hint}>{t('voice.unsupported')}</p>

  const start = async () => {
    setProblem(null)
    setState({ step: 'starting' })
    try {
      stream.current = await navigator.mediaDevices.getUserMedia({ audio: true })
    } catch (e) {
      const name = e instanceof DOMException ? e.name : ''
      setProblem(name === 'NotAllowedError' || name === 'SecurityError' ? 'denied' : name === 'NotFoundError' || name === 'OverconstrainedError' ? 'no_device' : 'failed')
      setState({ step: 'idle' })
      return
    }
    const chunks: Blob[] = []
    const r = new MediaRecorder(stream.current, { mimeType: type })
    const started = Date.now()
    limited.current = false
    r.ondataavailable = (e) => {
      if (e.data.size) chunks.push(e.data)
    }
    r.onerror = () => {
      release()
      setProblem('failed')
      setState({ step: 'idle' })
    }
    r.onstop = () => {
      release()
      const blob = new Blob(chunks, { type: type.split(';')[0] })
      if (!blob.size) {
        setProblem('failed')
        setState({ step: 'idle' })
        return
      }
      revoke()
      urlRef.current = URL.createObjectURL(blob)
      setState({ step: 'recorded', blob, url: urlRef.current, seconds: (Date.now() - started) / 1000, limited: limited.current })
    }
    recorder.current = r
    r.start(1000)
    limitTimer.current = window.setTimeout(() => {
      limited.current = true
      if (r.state !== 'inactive') r.stop()
    }, maxSeconds * 1000)
    setNow(started)
    setState({ step: 'recording', started })
  }
  const stop = () => {
    if (recorder.current && recorder.current.state !== 'inactive') recorder.current.stop()
  }
  const discard = () => {
    revoke()
    setState({ step: 'idle' })
    window.setTimeout(() => recordButton.current?.focus())
  }
  const use = () => {
    if (state.step !== 'recorded') return
    const base = state.blob.type
    const stamp = new Date()
    const name = t('voice.filename', { date: i18n.dateTime(stamp.toISOString()).replace(/[/:\\]/g, '-') })
    onUse(new File([state.blob], `${name}.${EXTENSIONS[base] ?? 'webm'}`, { type: base }))
    discard()
  }

  const elapsed = state.step === 'recording' ? (now - state.started) / 1000 : 0
  const announcement =
    state.step === 'recording'
      ? t('voice.recording_started', { max: duration(maxSeconds) })
      : state.step === 'recorded'
        ? t(state.limited ? 'voice.recorded_limit' : 'voice.recorded', { length: duration(state.seconds) })
        : ''
  return (
    <div className={styles.voice}>
      <p role="status" className="visually-hidden">
        {announcement}
      </p>
      {state.step === 'idle' || state.step === 'starting' ? (
        <>
          <Button ref={recordButton} className={ui.button} onPress={() => void start()} isDisabled={disabled || state.step === 'starting' || !maxSeconds}>
            <span aria-hidden="true">●</span> {t('voice.record')}
          </Button>
          <span className={ui.hint}>{t('voice.hint', { max: duration(maxSeconds) })}</span>
        </>
      ) : null}
      {state.step === 'recording' ? (
        <>
          <span className={styles.recording}>
            <span aria-hidden="true" className={styles.dot} />
            {t('voice.recording')}{' '}
            <span role="timer" aria-label={t('voice.elapsed', { length: duration(elapsed), max: duration(maxSeconds) })}>
              {duration(elapsed)} / {duration(maxSeconds)}
            </span>
          </span>
          <Button ref={stopButton} className={`${ui.button} ${ui.primary}`} onPress={stop}>
            {t('voice.stop')}
          </Button>
        </>
      ) : null}
      {state.step === 'recorded' ? (
        <>
          <audio className={styles.player} controls src={state.url} aria-label={t('voice.preview', { length: duration(state.seconds) })} />
          {state.limited ? <p className={ui.hint}>{t('voice.limit_reached', { max: duration(maxSeconds) })}</p> : null}
          <div className={ui.rowActions}>
            <Button className={`${ui.button} ${ui.primary}`} onPress={use} isDisabled={disabled}>
              {t('voice.use')}
            </Button>
            <Button className={ui.button} onPress={discard}>
              {t('voice.discard')}
            </Button>
          </div>
        </>
      ) : null}
      {problem ? (
        <p role="alert" className={ui.alert}>
          {t('voice.problem', { reason: problem })}
        </p>
      ) : null}
    </div>
  )
}
