import { defineConfig } from 'vitest/config'

// Sdílený balíček podmínek se v testech čte ze zdrojového TypeScriptu, build API používá jeho sestavený dist (ADR-200).
export default defineConfig({
  ssr: { resolve: { conditions: ['crm-source', 'node', 'development|production'] } },
  test: {
    include: ['test/**/*.test.ts'],
    fileParallelism: false,
    testTimeout: 20000,
    // Hook zakládá databázi, pouští migrace a připravuje data, potřebuje stejný limit jako test.
    // V CI běží testy API souběžně s testy webu a výchozích 10 s nestačí.
    hookTimeout: 20000,
  },
})
