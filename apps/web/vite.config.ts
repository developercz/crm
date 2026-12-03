import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

// API běží na stejném původu pod /v1, ve vývoji přes proxy, v provozu přes ingress (ADR-111).
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { '/v1': { target: process.env.API_URL ?? 'http://localhost:8080', changeOrigin: false } },
  },
  // Source mapy bez odkazu v souborech. Image webu je smaže, veřejně se zdrojový kód nevydává (ADR-116).
  build: { sourcemap: 'hidden' },
  test: {
    environment: 'jsdom',
    include: ['test/**/*.test.{ts,tsx}'],
    setupFiles: ['test/setup.ts'],
    css: { modules: { classNameStrategy: 'non-scoped' } },
  },
})
