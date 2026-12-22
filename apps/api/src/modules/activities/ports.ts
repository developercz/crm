import { definePort } from '../../platform/modules.js'
import type { Db, Tx } from '../../platform/db.js'

// Porty aktivit (ADR-139). Vlastní je modul aktivit, implementuje je modul příloh.

// Počet dostupných dokumentů přiložených k aktivitám, každý dokument jednou bez ohledu na verze. Aktivita bez příloh
// v mapě chybí. Časová osa podle něj načítá přílohy jen u aktivit, které je mají (ADR-51).
// Port je volitelný: modul příloh jde vypnout (ADR-137) a aktivity pak počet neuvádějí.
export type ActivityAttachmentCounts = (db: Db | Tx, activityIds: string[]) => Promise<Map<string, number>>

export const activityAttachmentCountsPort = definePort<ActivityAttachmentCounts>('activities', 'attachment_counts', { optional: true })

export const allActivityPorts = [activityAttachmentCountsPort]
