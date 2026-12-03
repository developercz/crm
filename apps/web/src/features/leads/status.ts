import type { Lead } from '../../api/types'

// Stavový model leadu (ADR-31, ADR-44, ADR-69). Do converted vede jen konverze.
export const STATUS_STEPS = ['new', 'contacted', 'qualified', 'converted'] as const

export type LeadAction = 'contacted' | 'qualified' | 'disqualified' | 'new' | 'convert'

// Akce, které stav leadu dovoluje. Oprávnění a politiky kontroluje volající.
export function allowedActions(status: Lead['status']): LeadAction[] {
  switch (status) {
    case 'new':
      return ['contacted', 'qualified', 'disqualified']
    case 'contacted':
      return ['qualified', 'disqualified']
    case 'qualified':
      return ['convert', 'disqualified']
    case 'disqualified':
      return ['new']
    default:
      return []
  }
}

// Lhůta první reakce uplynula a lead je stále nový (ADR-105).
export function responseOverdue(lead: Lead, now = Date.now()): boolean {
  return lead.status === 'new' && !!lead.first_response_due_at && new Date(lead.first_response_due_at).getTime() < now
}
