import { defineConfig, devices } from '@playwright/test'

// Hlavní úlohy Marketingu ve skutečném prohlížeči nad ukázkou s testovacím API v paměti (ADR-134, ADR-247).
// Doplňují testy v jsdom o vykreslení, kontrast, fokus a reflow 320 CSS px.
// Port jde změnit proměnnou E2E_PORT, když na výchozím běží jiná kopie ukázky (například souběžná větev).
const port = Number(process.env.E2E_PORT ?? 5184)
const desktop = { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 860 } }

export default defineConfig({
  testDir: 'e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]] : 'list',
  use: { baseURL: `http://127.0.0.1:${port}`, locale: 'cs-CZ', timezoneId: 'Europe/Prague', trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: desktop }],
  webServer: { command: `node_modules/.bin/vite --host 127.0.0.1 --port ${port} --strictPort`, url: `http://127.0.0.1:${port}/demo.html`, reuseExistingServer: !process.env.CI, timeout: 60_000 },
})
