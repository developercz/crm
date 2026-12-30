import type { ErasureParticipant } from '../../api/types'

// Zda smí přihlášený uživatel prominout potvrzení účasti. Stejná pravidla jako API: jen čekající potvrzení pozastaveného
// klienta s crm:privacy:approve, ne pro toho, kdo klienta v rozhodném okně pozastavil, a nikomu u pozastavení bez záznamu,
// kdo ho provedl (ADR-250, ADR-257).
export function waiverAvailability(p: ErasureParticipant, userId: string, canApprove: boolean): 'allowed' | 'blocked_self' | 'blocked_unknown' | 'none' {
  if (p.status !== 'due' || p.client_status !== 'suspended' || !canApprove) return 'none'
  if (p.suspended_by_unknown) return 'blocked_unknown'
  if (p.suspended_by.includes(userId)) return 'blocked_self'
  return 'allowed'
}
