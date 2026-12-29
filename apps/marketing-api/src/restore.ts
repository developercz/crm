import type { ValidateFunction } from 'ajv/dist/2020.js'
import { activeTenants, withTenant, type Db } from './platform/db.js'
import { journalStartAfter, type JournalName, type JournalReader } from './platform/journal.js'
import type { Registry } from './modules/index.js'
import type { ConsentJournalEntry } from './modules/consent/index.js'
import { forgetCrmRecords } from './modules/crm_connector/index.js'
import type { ErasureEntry } from './modules/privacy/index.js'

// Obnova ze zálohy (ADR-225 bod 5, ADR-227 bod 3, ADR-243). Odesílání je po obnově blokované, nástroj přehraje deník
// výmazů a pak odvolání, odhlášení a námitky z deníku souhlasů novější než bod obnovy a teprve potom odesílání zapne.
// Neplatná položka běh zastaví a odesílání zůstane blokované.

export type ReplaySummary = { erasure: Record<string, number>; consent: Record<string, number> }

export async function blockSending(db: Db, registry: Registry, restorePoint: Date): Promise<string[]> {
  const tenants = await activeTenants(db)
  for (const t of tenants) await withTenant(db, t, (tx) => registry.ports.delivery.blockSending(tx, restorePoint))
  return tenants
}

export async function replayJournals(opts: {
  db: Db
  registry: Registry
  readers: Record<JournalName, JournalReader>
  validators: Record<JournalName, ValidateFunction>
  since: Date
  openSending: boolean
  log?: (message: string, fields?: Record<string, unknown>) => void
}): Promise<ReplaySummary> {
  const summary: ReplaySummary = { erasure: {}, consent: {} }
  const count = (journal: JournalName, outcome: string) => (summary[journal][outcome] = (summary[journal][outcome] ?? 0) + 1)
  const tenants = await blockSending(opts.db, opts.registry, opts.since)
  for (const tenantId of tenants) {
    for (const journal of ['erasure', 'consent'] as const) {
      for await (const key of opts.readers[journal].list(`${tenantId}/`, journalStartAfter(tenantId, opts.since))) {
        const entry = JSON.parse((await opts.readers[journal].get(key)).toString('utf8')) as { tenant_id: string; occurred_at: string }
        if (!opts.validators[journal](entry)) throw new Error(`Položka deníku ${journal} ${key} neodpovídá schématu, obnova se zastavila a odesílání zůstává blokované`)
        if (entry.tenant_id !== tenantId) throw new Error(`Položka deníku ${journal} ${key} patří jinému tenantovi`)
        if (new Date(entry.occurred_at) < opts.since) continue
        const outcome = await withTenant(opts.db, tenantId, async (tx) => {
          if (journal === 'erasure') {
            const e = entry as unknown as ErasureEntry
            const r = await opts.registry.ports.privacy.replay(tx, e)
            if (r === 'applied') await forgetCrmRecords(tx, e.crm_records)
            return r
          }
          return opts.registry.ports.consent.replay(tx, entry as unknown as ConsentJournalEntry)
        })
        count(journal, outcome)
      }
    }
    if (opts.openSending) await withTenant(opts.db, tenantId, (tx) => opts.registry.ports.delivery.openSending(tx))
  }
  opts.log?.('deníky přehrány', summary)
  return summary
}
