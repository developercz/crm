import { expect, test } from '@playwright/test'
import { expectAccessible, expectReflow, open } from './support'

const FP = '0'.repeat(64)
// Balíček z testovacího prostředí: nový důvod prohry, citlivé oprávnění role a konflikt změny pole v ukázce (ADR-211).
const PACKAGE = {
  format: 'crm-config-package',
  format_version: 1,
  contract_version: '1.50.0',
  exported_at: '2026-12-27T08:00:00Z',
  source: { environment: 'staging' },
  modules: ['access', 'settings'],
  kinds: ['role', 'custom_field', 'reason_code'],
  items: [
    { kind: 'reason_code', key: 'deal_loss.termin', status: 'active', fingerprint: FP, data: { list: 'deal_loss', code: 'termin', label: 'Termín', label_translations: {}, order: 20 } },
    { kind: 'role', key: 'sales', status: 'active', fingerprint: FP, data: { permissions: ['crm:accounts:read', 'crm:accounts:write', 'crm:deals:read', 'crm:deals:write', 'crm:products:cost'] } },
    { kind: 'custom_field', key: 'account.obor', status: 'active', fingerprint: FP, data: { entity: 'account', key: 'obor', type: 'picklist', label: 'Obor podnikání s velmi dlouhým názvem, který se musí zalomit', label_translations: {}, options: [{ code: 'it', label: 'IT', label_translations: {}, active: true }] } },
  ],
  skipped: [{ kind: 'report', key: 'r1', reason: 'environment_reference' }],
  fingerprint: FP,
}

// Nahrání balíčku, náhled rozdílů s detailem změn, přepsání konfliktu a žádost o schválení citlivé změny (ADR-211, ADR-212).
test('konfigurace: nahrání balíčku, náhled rozdílů a použití se schválením', async ({ page }) => {
  await open(page, '/settings/config', 'Nastavení')
  await expect(page.getByRole('heading', { level: 2, name: 'Konfigurace' })).toBeVisible()
  await page.locator('input[type=file]').setInputFiles({ name: 'crm-konfigurace.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(PACKAGE)) })
  await expect(page.getByRole('heading', { level: 2, name: 'Náhled importu konfigurace' })).toBeVisible()
  await expect(page.getByText('Zbývá 1 nevyřešený konflikt.')).toBeVisible()
  await page.getByRole('button', { name: /Zobrazit 1 změnu položky Obor podnikání/ }).click()
  await expect(page.getByRole('table', { name: /Změny položky Obor podnikání/ })).toBeVisible()
  await expectAccessible(page)
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await expectAccessible(page)
  await page.setViewportSize({ width: 1440, height: 900 })
  // Výběr přepsání klávesnicí (WCAG 2.1.1).
  const overwrite = page.getByRole('checkbox', { name: /Přepsat změnu v tomto prostředí/ })
  await overwrite.focus()
  await page.keyboard.press('Space')
  await expect(overwrite).toBeChecked()
  await expect(page.getByText('Konflikty jsou vyřešené, balíček jde použít.')).toBeVisible()
  await page.getByRole('textbox', { name: /Důvod změny/ }).fill('Přenos z testu')
  await page.getByRole('button', { name: 'Použít balíček' }).click()
  await expect(page.getByRole('heading', { name: 'Čeká na schválení' })).toBeVisible()
  await expect(page.getByText('Svůj import schvalovat nemůžete, můžete ho stáhnout.')).toBeVisible()
  await expectAccessible(page)
})

// Schválení importu, o který požádal jiný správce.
test('konfigurace: schválení importu jiného správce', async ({ page }) => {
  await open(page, '/settings/config/imports/c0f10000-0000-4000-8000-000000000002', 'Nastavení')
  await expect(page.getByText(/Požádal Petr Svoboda/)).toBeVisible()
  await page.getByRole('button', { name: 'Schválit a použít' }).click()
  await expect(page.getByRole('heading', { name: 'Čeká na schválení' })).toHaveCount(0)
  await expect(page.getByText('Použito').first()).toBeVisible()
  await expectAccessible(page)
})
