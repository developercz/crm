import { defineConfig } from 'vitest/config'
import { defaultClientConditions } from 'vite'
import react from '@vitejs/plugin-react'

// API Marketingu běží na stejném původu pod /v1, ve vývoji přes proxy, v provozu přes ingress (ADR-111, ADR-247).
// Sdílené balíčky se čtou ze zdrojového TypeScriptu podmínkou exportu crm-source (ADR-222).
export default defineConfig({
  plugins: [react()],
  resolve: { conditions: ['crm-source', ...defaultClientConditions] },
  server: {
    port: 5183,
    proxy: { '/v1': { target: process.env.API_URL ?? 'http://localhost:8090', changeOrigin: false } },
  },
  build: { sourcemap: 'hidden' },
  test: {
    environment: 'jsdom',
    include: ['test/**/*.test.{ts,tsx}'],
    setupFiles: ['test/setup.ts'],
    testTimeout: 20000,
  },
})
