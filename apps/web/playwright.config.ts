import { defineConfig, devices } from '@playwright/test'

// Testy hlavních úloh pilotu ve skutečném prohlížeči nad ukázkou s testovacím API v paměti (ADR-134).
// Doplňují testy v jsdom o vykreslení, kontrast, fokus a reflow, které jsdom nepočítá.
const external = process.env.E2E_BASE_URL
const port = 5174
// Build ukázky s produkčními hlavičkami z nginx/security.conf pro test CSP (vite.csp.config.ts).
const cspPort = 5175
// Falešný mikrofon Chromia pro hlasovou poznámku (ADR-169): zařízení s testovacím tónem a povolení bez dotazu.
const fakeMicrophone = { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] }
const desktop = { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 }, launchOptions: fakeMicrophone, permissions: ['microphone'] }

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
  // Vnější adresa (E2E_BASE_URL) slouží jen hlavním úlohám nad ukázkou. Test CSP potřebuje build se známými hlavičkami.
  projects: external
    ? [{ name: 'chromium', testIgnore: 'csp.spec.ts', use: desktop }]
    : [
        { name: 'chromium', testIgnore: 'csp.spec.ts', use: desktop },
        { name: 'csp', testMatch: 'csp.spec.ts', use: { ...desktop, baseURL: `http://127.0.0.1:${cspPort}` } },
      ],
  webServer: external
    ? undefined
    : [
        { command: `node_modules/.bin/vite --host 127.0.0.1 --port ${port} --strictPort`, url: `http://127.0.0.1:${port}/demo.html`, reuseExistingServer: !process.env.CI, timeout: 60_000 },
        {
          command: `node_modules/.bin/vite build --config vite.csp.config.ts --logLevel error && node_modules/.bin/vite preview --config vite.csp.config.ts --host 127.0.0.1 --port ${cspPort} --strictPort`,
          url: `http://127.0.0.1:${cspPort}/demo.html`,
          reuseExistingServer: !process.env.CI,
          timeout: 120_000,
        },
      ],
})
