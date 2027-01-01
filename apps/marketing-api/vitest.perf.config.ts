import { defineConfig } from 'vitest/config'

// Zátěžový test odeslání 100 000 zpráv a předání do CRM (ADR-325). Běží jen lokálně příkazem
// pnpm --filter @crm/marketing-api perf:delivery, ne v CI: potřebuje Postgres 16 a Valkey, zakládá statisíce řádků
// a trvá minuty. Výsledky jsou v docs/marketing/data/vykon-odesilani.md.
export default defineConfig({
  ssr: { resolve: { conditions: ['crm-source', 'node', 'development|production'] } },
  test: {
    include: ['perf/**/*.perf.ts'],
    fileParallelism: false,
    testTimeout: 3_600_000,
    hookTimeout: 900_000,
  },
})
