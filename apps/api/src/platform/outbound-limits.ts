// Katalog limitů externích systémů pro bránu odchozích volání (ADR-163). Jsou to fakta o cizím API s odkazem
// na dokumentaci výrobce, ne pravidla firmy, proto patří ke kódu a mění se se změnou adaptéru. Limity závislé
// na tarifu zákazníka se neodhadují, brána je čte z hlaviček odpovědí zdroje. Katalog je horní mez, brána vždy
// respektuje 429 a Retry-After zdroje. Pravidla firmy (podíl realtime a rezerva pro jiné integrace) jsou politiky.

export const OUTBOUND_SYSTEMS = ['graph', 'docusign', 'erp', 'hubspot', 'salesforce', 'cnb', 'webhook', 'marketing'] as const
export type OutboundSystem = (typeof OUTBOUND_SYSTEMS)[number]

// Okno limitu: počet volání za počet sekund.
export type RateWindow = { limit: number; windowSeconds: number }

// Zbývající kapacita hlášená zdrojem v odpovědi. windowMs je doba do obnovení okna, daily znamená klouzavý denní
// limit bez pevného konce okna (Salesforce), u kterého rozhoduje rezerva běhu min_remaining_api_requests (ADR-160, C7).
export type ReportedCapacity = { remaining: number; max: number; windowMs: number | 'daily' }

export type SystemLimits = {
  // Limity výrobce na rozsah (účet, schránka). Prázdný seznam znamená limit podle tarifu, jen z odpovědí zdroje.
  rates: RateWindow[]
  // Nejvyšší počet souběžných volání na rozsah, null bez limitu.
  concurrency: number | null
  // Dokumentace výrobce, ze které katalog vychází (ověřeno 21. 12. 2026, zadání kvót kapitola 15).
  source: string
  // Zbývající kapacita z hlaviček odpovědi.
  reported?(headers: Headers, now: number): ReportedCapacity | null
  // Čekání v ms po 429 nebo 503 bez hlavičky Retry-After, null když ho zdroj neurčuje (pak odstup řídí adaptér).
  throttledWaitMs?(headers: Headers): number | null
}

const num = (h: Headers, name: string): number | null => {
  const v = h.get(name)
  if (v === null || !/^\d+(\.\d+)?$/.test(v.trim())) return null
  return Number(v)
}

export const OUTBOUND_LIMITS: Record<OutboundSystem, SystemLimits> = {
  // Microsoft Graph, služba Outlook: 10 000 požadavků za 10 minut a 4 souběžné na kombinaci aplikace a schránky.
  graph: {
    rates: [{ limit: 10_000, windowSeconds: 600 }],
    concurrency: 4,
    source: 'https://github.com/microsoftgraph/microsoft-graph-docs-contrib/blob/main/includes/throttling-outlook.md',
  },
  // DocuSign eSignature: 3 000 volání za hodinu a 500 za 30 s na účet, i v demo prostředí. Hlavičky x-ratelimit-*.
  docusign: {
    rates: [
      { limit: 3000, windowSeconds: 3600 },
      { limit: 500, windowSeconds: 30 },
    ],
    concurrency: null,
    source: 'https://docusign.com/blog/developers/dsdev-from-the-trenches-api-rate-limits',
    reported(h, now) {
      const remaining = num(h, 'x-ratelimit-remaining')
      const max = num(h, 'x-ratelimit-limit')
      const reset = num(h, 'x-ratelimit-reset')
      if (remaining === null || max === null || reset === null) return null
      return { remaining, max, windowMs: Math.max(0, reset * 1000 - now) }
    },
  },
  // ERP: limity API zatím nejsou známé (bod 5 plánu do pilotu). Brána respektuje 429 a Retry-After.
  erp: { rates: [], concurrency: null, source: 'specifikace ERP, zatím nedodána' },
  // HubSpot: limit podle tarifu účtu v okně X-HubSpot-RateLimit-Interval-Milliseconds. Krátkodobá 429 bez Retry-After
  // se čeká délku okna, denní limit (policyName DAILY) zastaví běh v adaptéru.
  hubspot: {
    rates: [],
    concurrency: null,
    source: 'developers.hubspot.com, API usage guidelines and limits (docs/provoz/import-dat.md)',
    reported(h) {
      const remaining = num(h, 'x-hubspot-ratelimit-remaining')
      const max = num(h, 'x-hubspot-ratelimit-max')
      if (remaining === null || max === null) return null
      return { remaining, max, windowMs: num(h, 'x-hubspot-ratelimit-interval-milliseconds') ?? 10_000 }
    },
    throttledWaitMs: (h) => num(h, 'x-hubspot-ratelimit-interval-milliseconds') ?? 10_000,
  },
  // Salesforce: klouzavý denní limit DailyApiRequests v hlavičce Sforce-Limit-Info api-usage=použito/max.
  salesforce: {
    rates: [],
    concurrency: null,
    source: 'developer.salesforce.com, Developer Limits and Allocations Quick Reference, API Request Limits (docs/provoz/import-dat.md)',
    reported(h) {
      const usage = /api-usage=(\d+)\/(\d+)/.exec(h.get('sforce-limit-info') ?? '')
      if (!usage) return null
      return { remaining: Number(usage[2]) - Number(usage[1]), max: Number(usage[2]), windowMs: 'daily' }
    },
  },
  // ČNB, kurzovní lístek devizového trhu (ADR-177). ČNB limity veřejného textového výstupu nezveřejňuje. Konektor stahuje
  // jeden lístek denně a při doplnění roční soubory, proto jedno souběžné volání na rozsah a jinak jen 429 a Retry-After.
  // Odchozí webhooky (ADR-218). Rozsah je id odběru. Limity cíle neznáme, příjemce je určuje odpovědí 429 a Retry-After,
  // dvě souběžná doručení na odběr chrání příjemce před zahlcením při dohánění fronty.
  webhook: {
    rates: [],
    concurrency: 2,
    source: 'Standard Webhooks, doporučení příjemcům (https://www.standardwebhooks.com, ověřeno 28. 12. 2026)',
  },
  // Vlastní aplikace Marketing, čtení stavu souhlasu pro detail kontaktu a leadu (ADR-237). Limit určuje kvóta Marketingu
  // pro klienta crm a jeho 429 s Retry-After, souběh čtyř volání na rozsah drží detail svižný a Marketing nezahltí.
  marketing: {
    rates: [],
    concurrency: 4,
    source: 'docs/plan/plan-marketing.md oddíl 14 a docs/integrace/marketing-souhlas.md (vlastní aplikace, ověřeno 29. 12. 2026)',
  },
  cnb: {
    rates: [],
    concurrency: 1,
    source: 'https://www.cnb.cz/cs/casto-kladene-dotazy/Kurzy-devizoveho-trhu-na-www-strankach-CNB (ověřeno 24. 12. 2026)',
  },
}
