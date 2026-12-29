import { defineConfig } from 'vitest/config'

// Sdílené balíčky se v testech čtou ze zdrojového TypeScriptu, build používá jejich sestavený dist (ADR-222).
export default defineConfig({
  ssr: { resolve: { conditions: ['crm-source', 'node', 'development|production'] } },
  test: {
    include: ['test/**/*.test.ts'],
    fileParallelism: false,
    testTimeout: 20000,
    hookTimeout: 20000,
  },
})
