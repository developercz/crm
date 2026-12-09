import { describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { fakeApi } from './fakeApi'
import { axeViolations } from './axe'

const READER = ['crm:deals:read', 'crm:leads:read', 'crm:users:read']
const renderApp = (fake: ReturnType<typeof fakeApi>, path: string) => render(<App api={fake.api} logout={() => {}} initialPath={path} />)
const lastQuery = (fake: ReturnType<typeof fakeApi>, path: string) => fake.calls.filter((c) => c.path === path).at(-1)!.query
const picker = () => screen.getByRole('button', { name: /Pohled/ })

describe('uložené pohledy (UX 5, ADR-121)', () => {
  it('výchozí pohled podle filtrů, Moje otevřené obchody nastaví vlastníka, pohled týmu nastaví pipeline', async () => {
    const fake = fakeApi({ permissions: READER })
    const { container } = renderApp(fake, '/deals')
    await screen.findByRole('rowheader', { name: /Licence/ })
    await waitFor(() => expect(picker().textContent).toContain('Otevřené obchody'))
    expect(await axeViolations(container)).toEqual([])
    await userEvent.click(picker())
    await userEvent.click(await screen.findByRole('option', { name: 'Moje otevřené obchody' }))
    await waitFor(() => expect(lastQuery(fake, '/v1/deals')).toMatchObject({ status: 'open', owner_id: fake.ME }))
    expect(screen.getByRole('button', { name: /Vlastník/ }).textContent).toContain('Já')
    await userEvent.click(picker())
    await userEvent.click(await screen.findByRole('option', { name: 'Velké obchody týmu' }))
    await waitFor(() => expect(lastQuery(fake, '/v1/deals')).toMatchObject({ status: 'open', pipeline_id: '50000000-0000-4000-8000-000000000001' }))
    expect(lastQuery(fake, '/v1/deals')!.owner_id).toBeUndefined()
    // Pohled týmu bez crm:settings:admin archivovat nejde.
    expect(screen.queryByRole('button', { name: /Archivovat pohled/ })).toBeNull()
  })

  it('neuložený filtr jde uložit jako soukromý pohled a pak archivovat', async () => {
    const fake = fakeApi({ permissions: READER })
    renderApp(fake, '/leads?filter=qualified')
    await waitFor(() => expect(picker().textContent).toContain('Neuložený filtr'))
    await userEvent.click(screen.getByRole('button', { name: 'Uložit pohled' }))
    const dialog = await screen.findByRole('dialog', { name: 'Uložit pohled' })
    // Bez crm:settings:admin se viditelnost nenabízí, pohled je soukromý.
    expect(within(dialog).queryByRole('radiogroup')).toBeNull()
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Název pohledu/ }), 'Kvalifikované')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(picker().textContent).toContain('Kvalifikované'))
    const post = fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/views')!
    expect(post.body).toEqual({
      entity_type: 'lead',
      name: 'Kvalifikované',
      visibility: 'private',
      filters: { status: 'qualified' },
      columns: ['last_name', 'company_name', 'status', 'first_response_due_at', 'owner_id'],
    })
    await userEvent.click(screen.getByRole('button', { name: 'Archivovat pohled Kvalifikované' }))
    await waitFor(() => expect(picker().textContent).toContain('Neuložený filtr'))
    expect((fake.calls.find((c) => c.path.endsWith('/archive'))!.opts as { ifMatch: number }).ifMatch).toBe(1)
  })

  it('správce může uložit pohled pro tým', async () => {
    const fake = fakeApi({ permissions: [...READER, 'crm:settings:admin'] })
    renderApp(fake, '/deals?status=lost')
    await userEvent.click(await screen.findByRole('button', { name: 'Uložit pohled' }))
    const dialog = await screen.findByRole('dialog', { name: 'Uložit pohled' })
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Název pohledu/ }), 'Prohry týmu')
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Celý tým' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/views')!.body).toEqual({
      entity_type: 'deal',
      name: 'Prohry týmu',
      visibility: 'team',
      team_id: '94000000-0000-4000-8000-000000000001',
      filters: { status: 'lost' },
      columns: ['name', 'account_name', 'stage_id', 'amount', 'expected_close_date', 'owner_id'],
    })
  })

  it('změněné řazení a sloupce jde uložit do vybraného pohledu s If-Match (ADR-125)', async () => {
    const fake = fakeApi({ permissions: READER })
    renderApp(fake, '/leads?filter=qualified')
    await userEvent.click(await screen.findByRole('button', { name: 'Uložit pohled' }))
    const dialog = await screen.findByRole('dialog', { name: 'Uložit pohled' })
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Název pohledu/ }), 'Kvalifikované')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(picker().textContent).toContain('Kvalifikované'))
    expect(screen.queryByRole('button', { name: /Uložit řazení a sloupce/ })).toBeNull()

    await userEvent.click(screen.getByRole('columnheader', { name: /^Jméno/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Sloupce' }))
    await userEvent.click(await screen.findByRole('checkbox', { name: 'E-mail' }))
    await userEvent.keyboard('{Escape}')
    // Seřazený seznam zůstává ve stejném pohledu.
    expect(picker().textContent).toContain('Kvalifikované')
    await userEvent.click(screen.getByRole('button', { name: 'Uložit řazení a sloupce do pohledu Kvalifikované' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: /Uložit řazení a sloupce/ })).toBeNull())
    const patch = fake.calls.find((c) => c.method === 'PATCH' && c.path.startsWith('/v1/views/'))!
    expect(patch.body).toEqual({
      filters: { status: 'qualified', sort: 'last_name' },
      columns: ['last_name', 'company_name', 'status', 'first_response_due_at', 'owner_id', 'email'],
    })
    expect((patch.opts as { ifMatch: number }).ifMatch).toBe(1)
  })
})
