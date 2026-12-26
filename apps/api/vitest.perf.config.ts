import { defineConfig } from 'vitest/config'

// Měření výkonu reportů na syntetických datech (ADR-185). Běží jen lokálně příkazem pnpm --filter @crm/api perf:reports,
// ne v CI: založí 100 000 obchodů a 1 000 000 aktivit, což trvá minuty a potřebuje stovky MB disku.
// Sdílený balíček podmínek se v testech čte ze zdrojového TypeScriptu, build API používá jeho sestavený dist (ADR-200).
export default defineConfig({
  ssr: { resolve: { conditions: ['crm-source', 'node', 'development|production'] } },
  test: {
    include: ['perf/**/*.perf.ts'],
    fileParallelism: false,
    testTimeout: 600000,
    hookTimeout: 900000,
  },
})
