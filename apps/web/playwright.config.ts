import { defineConfig, devices } from '@playwright/test'

// Testy hlavních úloh pilotu ve skutečném prohlížeči nad ukázkou s testovacím API v paměti (ADR-134).
// Doplňují testy v jsdom o vykreslení, kontrast, fokus a reflow, které jsdom nepočítá.
const external = process.env.E2E_BASE_URL
const port = 5174

export default defineConfig({
  testDir: 'e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]] : 'list',
  use: {
    baseURL: external ?? `http://127.0.0.1:${port}`,
    locale: 'cs-CZ',
    timezoneId: 'Europe/Prague',
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } } }],
  webServer: external
    ? undefined
    : { command: `node_modules/.bin/vite --host 127.0.0.1 --port ${port} --strictPort`, url: `http://127.0.0.1:${port}/demo.html`, reuseExistingServer: !process.env.CI, timeout: 60_000 },
})
