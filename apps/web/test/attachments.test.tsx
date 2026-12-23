import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { fakeApi } from './fakeApi'
import { axeViolations } from './axe'
import { sha256Hex } from '../src/features/attachments/upload'

const WRITER = ['crm:deals:read', 'crm:deals:write', 'crm:attachments:read', 'crm:attachments:write', 'crm:processes:read', 'crm:processes:write', 'crm:users:read']
const DEAL = '/deals/30000000-0000-4000-8000-000000000001'
const renderApp = (fake: ReturnType<typeof fakeApi>, path: string) => render(<App api={fake.api} logout={() => {}} initialPath={path} />)
const openTab = async () => userEvent.click(await screen.findByRole('tab', { name: 'Přílohy' }))
const versioned = (fake: ReturnType<typeof fakeApi>) => fake.calls.filter((c) => c.method === 'POST' && c.path.startsWith('/v1/attachments'))

afterEach(() => vi.restoreAllMocks())

describe('přílohy (ADR-51, ADR-106)', () => {
  it('SHA-256 souboru v hex tvaru', async () => {
    expect(await sha256Hex(new Blob(['abc']))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })

  it('nahrání: začátek s velikostí a SHA-256, PUT do úložiště s hlavičkami z API, potvrzení s If-Match', async () => {
    const fake = fakeApi({ permissions: WRITER })
    const { container } = renderApp(fake, DEAL)
    await openTab()
    expect(await screen.findByRole('rowheader', { name: 'smlouva.pdf' })).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])
    const file = new File(['abc'], 'nabidka.pdf', { type: 'application/pdf' })
    await userEvent.upload(container.querySelector('input[type=file]') as HTMLInputElement, file)
    expect(await screen.findByRole('rowheader', { name: 'nabidka.pdf' })).toBeTruthy()
    const [init, complete] = versioned(fake)
    expect(init!.body).toEqual({ parent_type: 'deal', parent_id: '30000000-0000-4000-8000-000000000001', filename: 'nabidka.pdf', mime: 'application/pdf', size_bytes: 3, sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' })
    expect(fake.uploads).toEqual([{ url: expect.stringMatching(/^https:\/\/s3\.test\/put\//), headers: { 'x-amz-checksum-sha256': 'b64' }, size: 3 }])
    expect(complete!.path).toMatch(/\/complete$/)
    expect((complete!.opts as { ifMatch: number }).ifMatch).toBe(1)
  })

  it('nová verze dokumentu, stažení a archivace s potvrzením', async () => {
    // Okno se otevře hned při kliknutí a po vydání URL se na ni přesměruje, jinak by ho prohlížeč zablokoval.
    const target = { location: { href: '' }, opener: window as unknown, close: vi.fn() }
    const open = vi.spyOn(window, 'open').mockImplementation(() => target as unknown as Window)
    const fake = fakeApi({ permissions: WRITER })
    const { container } = renderApp(fake, DEAL)
    await openTab()
    await screen.findByRole('rowheader', { name: 'smlouva.pdf' })
    const inputs = container.querySelectorAll('input[type=file]')
    await userEvent.upload(inputs[1] as HTMLInputElement, new File(['v2'], 'smlouva.pdf', { type: 'application/pdf' }))
    await waitFor(() => expect(screen.getByText('v2')).toBeTruthy())
    expect(versioned(fake)[0]!.body).toMatchObject({ document_id: '81000000-0000-4000-8000-000000000001' })

    await userEvent.click(screen.getByRole('button', { name: 'Stáhnout smlouva.pdf' }))
    expect(open).toHaveBeenCalledWith('', '_blank')
    await waitFor(() => expect(target.location.href).toMatch(/^https:\/\/s3\.test\/get\//))
    expect(target.opener).toBeNull()

    await userEvent.click(screen.getByRole('button', { name: 'Archivovat smlouva.pdf' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Archivovat přílohu' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Archivovat' }))
    // Archivuje se verze. Seznam pak ukáže předchozí dostupnou verzi dokumentu.
    await waitFor(() => expect(screen.getByText('v1')).toBeTruthy())
    expect(screen.queryByText('v2')).toBeNull()
    const archive = versioned(fake).find((c) => c.path.endsWith('/archive'))!
    expect((archive.opts as { ifMatch: number }).ifMatch).toBe(2)
  })

  it('archivace nese revizi z otevření potvrzení a souběžnou změnu odmítne', async () => {
    const fake = fakeApi({ permissions: WRITER })
    renderApp(fake, DEAL)
    await openTab()
    await userEvent.click(await screen.findByRole('button', { name: 'Archivovat smlouva.pdf' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Archivovat přílohu' })
    // Jiný uživatel mezitím přílohu změnil.
    fake.attachments[0]!.revision = 3
    await userEvent.click(within(dialog).getByRole('button', { name: 'Archivovat' }))
    expect(await screen.findByText(/Záznam mezitím změnil někdo jiný/)).toBeTruthy()
    expect(fake.attachments[0]!.status).toBe('available')
  })

  it('právní kontrola se spouští s vybranou verzí smlouvy', async () => {
    const fake = fakeApi({ permissions: WRITER })
    // Na obchodu běží právní kontrola a druhou API odmítne s 409. Nová verze smlouvy jde do kontroly až po ukončení té běžící.
    Object.assign(fake.processes.find((x) => x.type === 'legal_review' && x.parent_id === '30000000-0000-4000-8000-000000000001' && x.status === 'active')!, { status: 'cancelled' })
    renderApp(fake, DEAL)
    await userEvent.click(await screen.findByRole('button', { name: 'Spustit podproces' }))
    const dialog = await screen.findByRole('dialog', { name: 'Spustit podproces' })
    await userEvent.click(within(dialog).getByRole('button', { name: /Typ/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Právní kontrola' }))
    expect((within(dialog).getByRole('button', { name: 'Spustit' }) as HTMLButtonElement).disabled).toBe(true)
    await userEvent.click(await within(dialog).findByRole('button', { name: /Verze smlouvy/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'smlouva.pdf · v1' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Spustit' }))
    await screen.findByRole('heading', { name: 'Právní kontrola', level: 1 })
    expect(fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/processes')!.body).toEqual({
      type: 'legal_review',
      parent_type: 'deal',
      parent_id: '30000000-0000-4000-8000-000000000001',
      attachment_id: '80000000-0000-4000-8000-000000000001',
    })
  })
})
