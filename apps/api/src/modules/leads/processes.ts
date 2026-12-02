import type { RequestContext } from '../../platform/modules.js'

// Podprocesy leadu při konverzi (ADR-66, ADR-73). Implementaci dodá modul podprocesů D8.
export type LeadProcesses = {
  active(ctx: RequestContext, leadId: string): Promise<string[]>
  // Přenese všechny podprocesy leadu, aktivní i ukončené, na obchod v transakci konverze.
  transfer(ctx: RequestContext, leadId: string, dealId: string): Promise<string[]>
  cancelActive(ctx: RequestContext, leadId: string, reason: string): Promise<string[]>
}

// Bez modulu D8 žádné podprocesy neexistují.
export const noProcesses: LeadProcesses = {
  async active() {
    return []
  },
  async transfer() {
    return []
  },
  async cancelActive() {
    return []
  },
}
