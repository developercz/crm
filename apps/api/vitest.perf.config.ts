import { defineConfig } from 'vitest/config'

// Měření výkonu reportů na syntetických datech (ADR-185). Běží jen lokálně příkazem pnpm --filter @crm/api perf:reports,
// ne v CI: založí 100 000 obchodů a 1 000 000 aktivit, což trvá minuty a potřebuje stovky MB disku.
export default defineConfig({
  test: {
    include: ['perf/**/*.perf.ts'],
    fileParallelism: false,
    testTimeout: 600000,
    hookTimeout: 900000,
  },
})
