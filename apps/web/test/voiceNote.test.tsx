import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { fakeApi } from './fakeApi'
import { axeViolations } from './axe'
import { voiceType } from '../src/features/activities/VoiceRecorder'

const WRITER = ['crm:accounts:read', 'crm:contacts:read', 'crm:contacts:write', 'crm:activities:read', 'crm:activities:write', 'crm:attachments:read', 'crm:attachments:write', 'crm:users:read']
const EVA = '/contacts/20000000-0000-4000-8000-000000000001'
const renderApp = (fake: ReturnType<typeof fakeApi>) => render(<App api={fake.api} logout={() => {}} initialPath={EVA} />)

// Napodobený MediaRecorder: start a stop vydají kus dat a událost stop jako prohlížeč.
let supported: string[] = []
const recorders: FakeRecorder[] = []
class FakeRecorder {
  static isTypeSupported = (t: string) => supported.includes(t)
  state: 'inactive' | 'recording' = 'inactive'
  ondataavailable: ((e: { data: Blob }) => void) | null = null
  onstop: (() => void) | null = null
  onerror: (() => void) | null = null
  constructor(
    readonly stream: MediaStream,
    readonly options: { mimeType: string },
  ) {
    recorders.push(this)
  }
  start() {
    this.state = 'recording'
  }
  stop() {
    this.state = 'inactive'
    this.ondataavailable?.({ data: new Blob(['zvuk'], { type: this.options.mimeType }) })
    this.onstop?.()
  }
}
const track = { stop: vi.fn() }
const getUserMedia = vi.fn()

beforeEach(() => {
  supported = ['audio/webm;codecs=opus', 'audio/mp4']
  recorders.length = 0
  track.stop.mockReset()
  getUserMedia.mockReset().mockResolvedValue({ getTracks: () => [track] })
  vi.stubGlobal('MediaRecorder', FakeRecorder)
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true })
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:nahravka')
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('maybe')
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  Reflect.deleteProperty(navigator, 'mediaDevices')
})

async function openNote(fake = fakeApi({ permissions: WRITER })) {
  renderApp(fake)
  await userEvent.click(await screen.findByRole('button', { name: 'Přidat poznámku' }))
  return { fake, dialog: await screen.findByRole('dialog', { name: 'Poznámka' }) }
}

describe('hlasová poznámka (ADR-169)', () => {
  it('formát: WebM s Opus, jinak MP4 jako Safari, bez MediaRecorder nic', () => {
    expect(voiceType()).toBe('audio/webm;codecs=opus')
    supported = ['audio/mp4']
    expect(voiceType()).toBe('audio/mp4')
    supported = []
    expect(voiceType()).toBeNull()
    vi.stubGlobal('MediaRecorder', undefined)
    expect(voiceType()).toBeNull()
  })

  it('nahrání, zastavení, přehrání před uložením, přidání k poznámce a nahrání jako příloha aktivity', async () => {
    const { fake, dialog } = await openNote()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Nahrát hlasovou poznámku' }))
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true })
    expect(recorders[0]!.options.mimeType).toBe('audio/webm;codecs=opus')
    expect(within(dialog).getByText('Nahrávání běží, nejvýš 5:00.').getAttribute('role')).toBe('status')
    expect(within(dialog).getByRole('timer').getAttribute('aria-label')).toMatch(/^Nahráno 0:0\d z 5:00$/)
    const stop = within(dialog).getByRole('button', { name: 'Zastavit nahrávání' })
    await waitFor(() => expect(document.activeElement).toBe(stop))
    // Dokud je nahrávka rozpracovaná, poznámka se neuloží.
    expect(within(dialog).getByRole('button', { name: 'Uložit' }).hasAttribute('disabled')).toBe(true)
    await userEvent.keyboard('{Enter}')
    expect(track.stop).toHaveBeenCalled()
    const preview = within(dialog).getByLabelText(/^Náhled nahrávky/) as HTMLAudioElement
    expect(preview.getAttribute('src')).toBe('blob:nahravka')
    expect(await axeViolations(dialog)).toEqual([])
    await userEvent.click(within(dialog).getByRole('button', { name: 'Přidat k poznámce' }))
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:nahravka')
    expect(within(dialog).getByText(/^Hlasová poznámka .+\.webm$/)).toBeTruthy()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const init = fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/attachments')!.body as { parent_type: string; parent_id: string; mime: string; filename: string }
    expect(init).toMatchObject({ parent_type: 'activity', parent_id: fake.activities[0]!.id, mime: 'audio/webm' })
    expect(init.filename).not.toMatch(/[/:\\]/)
  })

  it('Safari nahraje MP4 a soubor má příponu m4a', async () => {
    supported = ['audio/mp4']
    const { dialog } = await openNote()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Nahrát hlasovou poznámku' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Zastavit nahrávání' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Přidat k poznámce' }))
    expect(within(dialog).getByText(/^Hlasová poznámka .+\.m4a$/)).toBeTruthy()
  })

  it('zahození vrátí fokus na nahrávání a uvolní náhled', async () => {
    const { dialog } = await openNote()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Nahrát hlasovou poznámku' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Zastavit nahrávání' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Zahodit nahrávku' }))
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:nahravka')
    const record = within(dialog).getByRole('button', { name: 'Nahrát hlasovou poznámku' })
    await waitFor(() => expect(document.activeElement).toBe(record))
    expect(within(dialog).getByRole('button', { name: 'Uložit' }).hasAttribute('disabled')).toBe(false)
  })

  it('po nejdelší délce z politiky se nahrávání samo zastaví', async () => {
    const { dialog } = await openNote()
    // Až po otevření dialogu, jinak by se chytily i časovače knihoven se stejnou délkou (cache dotazů má 5 minut).
    const timeout = vi.spyOn(window, 'setTimeout')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Nahrát hlasovou poznámku' }))
    const limit = timeout.mock.calls.findLast(([, ms]) => ms === 300_000)
    expect(limit).toBeTruthy()
    ;(limit![0] as () => void)()
    expect(await within(dialog).findByText('Nahrávání se zastavilo po nejdelší povolené délce 5:00.')).toBeTruthy()
    expect(track.stop).toHaveBeenCalled()
  })

  it('zamítnutý mikrofon a prohlížeč bez nahrávání', async () => {
    getUserMedia.mockRejectedValue(new DOMException('ne', 'NotAllowedError'))
    const { dialog } = await openNote()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Nahrát hlasovou poznámku' }))
    expect(within(dialog).getByRole('alert').textContent).toContain('Prohlížeč nemá povolený mikrofon')
    expect(recorders).toHaveLength(0)
  })

  it('bez MediaRecorder dialog nahrávání nenabídne', async () => {
    vi.stubGlobal('MediaRecorder', undefined)
    const { dialog } = await openNote()
    expect(within(dialog).getByText('Tento prohlížeč hlasovou poznámku nahrát neumí.')).toBeTruthy()
    expect(within(dialog).queryByRole('button', { name: 'Nahrát hlasovou poznámku' })).toBeNull()
  })

  it('zavření dialogu během nahrávání uvolní mikrofon', async () => {
    const { dialog } = await openNote()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Nahrát hlasovou poznámku' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Zrušit' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(track.stop).toHaveBeenCalled()
  })

  it('hovor a schůzka hlasovou poznámku nenabízí', async () => {
    renderApp(fakeApi({ permissions: WRITER }))
    await userEvent.click(await screen.findByRole('button', { name: 'Zapsat hovor' }))
    const dialog = await screen.findByRole('dialog', { name: 'Hovor' })
    expect(within(dialog).queryByRole('button', { name: 'Nahrát hlasovou poznámku' })).toBeNull()
  })

  it('přehrávač u aktivity vydá URL až po stisku Přehrát', async () => {
    const fake = fakeApi({ permissions: WRITER })
    renderApp(fake)
    const play = await screen.findByRole('button', { name: 'Přehrát Hlasová poznámka 3. 12. 2026 14-10.wav' })
    const downloads = () => fake.calls.filter((c) => c.path.endsWith('/download'))
    expect(downloads()).toHaveLength(0)
    await userEvent.click(play)
    const player = await screen.findByLabelText('Přehrávač Hlasová poznámka 3. 12. 2026 14-10.wav')
    expect(player.getAttribute('src')).toBe('https://s3.test/get/80000000-0000-4000-8000-000000000005')
    expect(downloads().map((c) => c.path)).toEqual(['/v1/attachments/80000000-0000-4000-8000-000000000005/download'])
    // Vypršená URL: přehrávač ohlásí chybu a nabídne nové vydání.
    player.dispatchEvent(new Event('error'))
    expect(await screen.findByRole('button', { name: 'Přehrát Hlasová poznámka 3. 12. 2026 14-10.wav' })).toBeTruthy()
    expect(screen.getByText(/Odkaz mohl vypršet/)).toBeTruthy()
  })

  it('formát, který prohlížeč nepřehraje, nabídne jen stažení', async () => {
    vi.mocked(HTMLMediaElement.prototype.canPlayType).mockReturnValue('')
    renderApp(fakeApi({ permissions: WRITER }))
    expect(await screen.findByText('Tento prohlížeč formát nahrávky nepřehraje. Stáhněte soubor.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Stáhnout Hlasová poznámka 3. 12. 2026 14-10.wav' })).toBeTruthy()
  })
})
