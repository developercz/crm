import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { ApiError } from '../src/api/client'
import { fakeApi } from './fakeApi'
import { axeViolations } from './axe'

const WRITER = ['crm:accounts:read', 'crm:contacts:read', 'crm:contacts:write', 'crm:activities:read', 'crm:activities:write', 'crm:attachments:read', 'crm:attachments:write', 'crm:users:read']
const READER = ['crm:accounts:read', 'crm:contacts:read', 'crm:activities:read', 'crm:attachments:read', 'crm:users:read']
const EVA_ID = '20000000-0000-4000-8000-000000000001'
const EVA = `/contacts/${EVA_ID}`
const LOCKED = '/contacts/20000000-0000-4000-8000-000000000002'
const renderApp = (fake: ReturnType<typeof fakeApi>, path: string) => render(<App api={fake.api} logout={() => {}} initialPath={path} />)
const timeline = () => screen.getByRole('region', { name: 'Aktivity' })
const attachmentLists = (fake: ReturnType<typeof fakeApi>) => fake.calls.filter((c) => c.method === 'GET' && c.path === '/v1/attachments' && (c.query as { parent_type?: string })?.parent_type === 'activity')
const inits = (fake: ReturnType<typeof fakeApi>) => fake.calls.filter((c) => c.method === 'POST' && c.path === '/v1/attachments')

async function openNote(fake: ReturnType<typeof fakeApi>) {
  renderApp(fake, EVA)
  await userEvent.click(await screen.findByRole('button', { name: 'Přidat poznámku' }))
  return screen.findByRole('dialog', { name: 'Poznámka' })
}
const pickFiles = (dialog: HTMLElement, files: File[]) => userEvent.upload(dialog.querySelector('input[type=file]') as HTMLInputElement, files)

afterEach(() => vi.restoreAllMocks())

describe('přílohy aktivit v časové ose (ADR-51, ADR-106)', () => {
  it('poznámka ukáže přílohu se stažením a seznam se načte jen u aktivity s přílohami', async () => {
    const target = { location: { href: '' }, opener: window as unknown, close: vi.fn() }
    const open = vi.spyOn(window, 'open').mockImplementation(() => target as unknown as Window)
    const fake = fakeApi({ permissions: WRITER })
    const { container } = renderApp(fake, EVA)
    const file = await within(await screen.findByRole('list', { name: 'Přílohy aktivity Po schůzce' })).findByRole('button', { name: 'Stáhnout tabule po schůzce.jpg' })
    expect(attachmentLists(fake).map((c) => (c.query as { parent_id: string }).parent_id)).toEqual(['90000000-0000-4000-8000-000000000003'])
    expect(await axeViolations(container)).toEqual([])
    await userEvent.click(file)
    expect(open).toHaveBeenCalledWith('', '_blank')
    await waitFor(() => expect(target.location.href).toBe('https://s3.test/get/80000000-0000-4000-8000-000000000004'))
    expect(target.opener).toBeNull()
  })

  it('zápis poznámky se soubory: nejdřív aktivita, potom každý soubor jako příloha aktivity', async () => {
    const fake = fakeApi({ permissions: WRITER })
    const dialog = await openNote(fake)
    expect(await axeViolations(dialog)).toEqual([])
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Předmět' }), 'Diktát z auta')
    await pickFiles(dialog, [new File(['abc'], 'nabídka.pdf', { type: 'application/pdf' }), new File(['x'], 'foto.png', { type: 'image/png' })])
    expect(within(dialog).getByText('nabídka.pdf')).toBeTruthy()
    // Soubor jde před uložením odebrat klávesnicí.
    within(dialog).getByRole('button', { name: 'Odebrat soubor foto.png' }).focus()
    await userEvent.keyboard('{Enter}')
    expect(within(dialog).queryByText('foto.png')).toBeNull()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const created = fake.activities[0]!
    expect(created).toMatchObject({ kind: 'note', subject: 'Diktát z auta', contact_id: EVA_ID })
    expect(inits(fake).map((c) => c.body)).toEqual([expect.objectContaining({ parent_type: 'activity', parent_id: created.id, filename: 'nabídka.pdf', size_bytes: 3 })])
    const order = fake.calls.filter((c) => c.method === 'POST').map((c) => c.path)
    expect(order.indexOf('/v1/activities')).toBeLessThan(order.indexOf('/v1/attachments'))
    expect(await within(await screen.findByRole('list', { name: 'Přílohy aktivity Diktát z auta' })).findByRole('button', { name: 'Stáhnout nabídka.pdf' })).toBeTruthy()
  })

  it('selhání úložiště: aktivita zůstane uložená a opakování nahraje soubor ke stejné aktivitě', async () => {
    const fake = fakeApi({ permissions: WRITER })
    const dialog = await openNote(fake)
    await pickFiles(dialog, [new File(['abc'], 'zápis.txt', { type: 'text/plain' })])
    fake.failNext.set('PUT storage', new ApiError(403, { type: 'about:blank', title: 'Forbidden', status: 403 }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    expect(await within(dialog).findByText('Aktivita je uložená, ale některé soubory se nenahrály. Zkuste je nahrát znovu.')).toBeTruthy()
    expect(within(dialog).getByText('Úložiště soubor nepřijalo. Zkuste ho nahrát znovu.')).toBeTruthy()
    expect((within(dialog).getByRole('textbox', { name: 'Předmět' }) as HTMLInputElement).readOnly).toBe(true)
    await userEvent.click(within(dialog).getByRole('button', { name: 'Nahrát znovu' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(fake.calls.filter((c) => c.method === 'POST' && c.path === '/v1/activities')).toHaveLength(1)
    expect(inits(fake).map((c) => (c.body as { parent_id: string }).parent_id)).toEqual([fake.activities[0]!.id, fake.activities[0]!.id])
  })

  it('chyby API při nahrání: zamčený záznam 409, kvóta 429 a vypnutý modul 503 přes ProblemAlert', async () => {
    const fake = fakeApi({ permissions: WRITER })
    renderApp(fake, EVA)
    const attach = await screen.findByRole('button', { name: 'Přiložit soubor k aktivitě Po schůzce' })
    const input = attach.parentElement!.querySelector('input[type=file]') as HTMLInputElement
    const cases: [ApiError, RegExp][] = [
      [fake.problem(409, 'conflict', 'Záznam je zamčený žádostí o výmaz'), /Záznam je zamčený žádostí o výmaz/],
      [new ApiError(429, { type: 'https://crm.example.cz/problems/rate-limited', title: 'Překročen limit', status: 429 }, false, 2), /Akci můžete zopakovat/],
      [new ApiError(503, { type: 'https://crm.example.cz/problems/module-disabled', title: 'Modul je vypnutý', status: 503 }), /dočasně vypnutá/],
    ]
    for (const [error, text] of cases) {
      fake.failNext.set('POST /v1/attachments', error)
      await userEvent.upload(input, new File(['a'], 'a.txt', { type: 'text/plain' }))
      expect(await screen.findByText(text)).toBeTruthy()
    }
  })

  // Stránka otevřená během anonymizace ještě nabízí zápis. API ho odmítne s 409 subject-anonymized (ADR-170)
  // a uživatel vidí přeložený titulek i detail z API, ne obecnou chybu.
  it('zápis k záznamu anonymizovanému mezitím: poznámka i příloha ukážou titulek a detail 409 subject-anonymized', async () => {
    const anonymized = (detail: string) =>
      new ApiError(409, { type: 'https://crm.example.cz/problems/subject-anonymized', title: 'Záznam je anonymizovaný výmazem osobních údajů', status: 409, detail })
    const fake = fakeApi({ permissions: WRITER })
    const dialog = await openNote(fake)
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Předmět' }), 'Po telefonu')
    fake.failNext.set('POST /v1/activities', anonymized('Navázaný kontakt nebo lead je anonymizovaný výmazem osobních údajů, aktivitu k němu nelze zapsat'))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    const alert = await within(dialog).findByRole('alert')
    expect(alert.textContent).toContain('Záznam je anonymizovaný výmazem osobních údajů')
    expect(alert.textContent).toContain('aktivitu k němu nelze zapsat')
    expect(fake.activities.some((a) => a.subject === 'Po telefonu')).toBe(false)
    await userEvent.click(within(dialog).getByRole('button', { name: 'Zrušit' }))

    const attach = await screen.findByRole('button', { name: 'Přiložit soubor k aktivitě Po schůzce' })
    fake.failNext.set('POST /v1/attachments', anonymized('Kontakt nebo lead je anonymizovaný výmazem osobních údajů, přílohu ani její novou verzi k němu nelze nahrát'))
    await userEvent.upload(attach.parentElement!.querySelector('input[type=file]') as HTMLInputElement, new File(['a'], 'a.txt', { type: 'text/plain' }))
    expect(await screen.findByText('Záznam je anonymizovaný výmazem osobních údajů')).toBeTruthy()
    expect(screen.getByText(/přílohu ani její novou verzi k němu nelze nahrát/)).toBeTruthy()
  })

  it('soubor nad 100 MB se do poznámky nepřidá', async () => {
    const fake = fakeApi({ permissions: WRITER })
    const dialog = await openNote(fake)
    const big = new File(['x'], 'video.mp4', { type: 'video/mp4' })
    Object.defineProperty(big, 'size', { value: 104_857_601 })
    await pickFiles(dialog, [big])
    expect(within(dialog).getByRole('alert').textContent).toContain('video.mp4')
    expect(within(dialog).queryByRole('button', { name: 'Odebrat soubor video.mp4' })).toBeNull()
  })

  it('čtenář přílohy vidí a stáhne, přidat soubor nemůže', async () => {
    renderApp(fakeApi({ permissions: READER }), EVA)
    expect(await screen.findByRole('button', { name: 'Stáhnout tabule po schůzce.jpg' })).toBeTruthy()
    expect(within(timeline()).queryByRole('button', { name: /Přiložit soubor/ })).toBeNull()
  })

  it('zamčený kontakt nenabízí přiložení souboru ani v panelu Přílohy', async () => {
    renderApp(fakeApi({ permissions: WRITER }), LOCKED)
    await userEvent.click(await screen.findByRole('tab', { name: 'Přílohy' }))
    expect(await screen.findByText('Zatím žádné přílohy.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Nahrát soubor' })).toBeNull()
  })

  it('s vypnutým modulem příloh časová osa přílohy ani výběr souboru neukazuje (ADR-137)', async () => {
    const fake = fakeApi({ permissions: WRITER, disabledModules: ['attachments'] })
    renderApp(fake, EVA)
    expect(await screen.findByText('Po schůzce')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /tabule po schůzce/ })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Přidat poznámku' }))
    const dialog = await screen.findByRole('dialog', { name: 'Poznámka' })
    expect(within(dialog).queryByRole('button', { name: 'Přidat soubor' })).toBeNull()
    expect(attachmentLists(fake)).toEqual([])
  })

  it('firma a kontakt mají přílohy jako související seznam', async () => {
    renderApp(fakeApi({ permissions: WRITER }), '/accounts/10000000-0000-4000-8000-000000000000')
    await userEvent.click(await screen.findByRole('tab', { name: 'Související' }))
    expect(await screen.findByRole('rowheader', { name: 'rámcová smlouva.pdf' })).toBeTruthy()
  })
})
