import { join } from 'node:path'
import { mergeConfig } from 'vite'
import base from './vite.config.ts'
import { securityHeaders } from './e2e/securityHeaders.ts'

// Build ukázky servírovaný s produkčními bezpečnostními hlavičkami z nginx/security.conf (ADR-116).
// Vývojový server Vite vkládá styly a skripty inline a produkční CSP by nesplnil, proto test CSP běží nad buildem.
// Jen pro testy v prohlížeči, do image se nedostane, image staví jen index.html.
export default mergeConfig(base, {
  build: {
    outDir: join(import.meta.dirname, 'node_modules/.cache/e2e-csp'),
    emptyOutDir: true,
    rolldownOptions: { input: join(import.meta.dirname, 'demo.html') },
  },
  preview: { headers: securityHeaders() },
})
