import { defineConfig } from 'vitest/config'

// Sdílený jazyk podmínek se v testech čte ze zdrojového TypeScriptu, build používá jeho sestavený dist.
export default defineConfig({
  ssr: { resolve: { conditions: ['crm-source', 'node', 'development|production'] } },
  test: { include: ['test/**/*.test.ts'] },
})
