import { definePort } from '../../platform/modules.js'
import type { Db, Tx } from '../../platform/db.js'

// Porty modulu nastavení (ADR-139). Vlastní je modul nastavení, implementuje je konektor kurzů fx.

// Měny posledního kurzovního lístku ČNB pro ověření politik allowed_currencies a group_currency (ADR-181). Prázdný seznam
// znamená, že lístek ještě není stažený. Port je volitelný: konektor kurzů jde vypnout (ADR-137) a nastavení bez něj běží dál,
// jen měnu mimo CZK do politik nepřidá.
export type CurrencyCatalog = (db: Db | Tx) => Promise<string[]>

export const currencyCatalogPort = definePort<CurrencyCatalog>('settings', 'currency_catalog', { optional: true })

export const allSettingsPorts = [currencyCatalogPort]
