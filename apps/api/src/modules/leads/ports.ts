import { definePort } from '../../platform/modules.js'
import type { RequestContext } from '../../platform/modules.js'

// Porty leadů (ADR-139). Vlastní je modul leadů, implementují je moduly podprocesů a deduplikace.

// Podprocesy leadu při konverzi (ADR-66, ADR-73). Implementuje modul podprocesů D8.
export type LeadProcesses = {
  active(ctx: RequestContext, leadId: string): Promise<string[]>
  // Přenese všechny podprocesy leadu, aktivní i ukončené, na obchod v transakci konverze.
  transfer(ctx: RequestContext, leadId: string, dealId: string): Promise<string[]>
  cancelActive(ctx: RequestContext, leadId: string, reason: string): Promise<string[]>
}

// Kandidáti duplicit v rozsahu dat uživatele, bez příchozích údajů (ADR-83). Implementuje modul deduplikace.
export type DuplicateFinder = (ctx: RequestContext, leadId: string) => Promise<string[]>

export const leadProcessesPort = definePort<LeadProcesses>('leads', 'processes')
export const leadDuplicatesPort = definePort<DuplicateFinder>('leads', 'duplicates')

export const allLeadPorts = [leadProcessesPort, leadDuplicatesPort]
