import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    fileParallelism: false,
    testTimeout: 20000,
    // Hook zakládá databázi, pouští migrace a připravuje data, potřebuje stejný limit jako test.
    // V CI běží testy API souběžně s testy webu a výchozích 10 s nestačí.
    hookTimeout: 20000,
  },
})
