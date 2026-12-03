import type { Contact, Lead } from '../../api/types'

// Jméno osoby pro zobrazení. Anonymizovaný záznam ukazuje jen štítek, ne zbytky údajů (ADR-59).
export function contactName(c: Pick<Contact, 'first_name' | 'last_name' | 'anonymized_at'> | Pick<Lead, 'first_name' | 'last_name' | 'anonymized_at'>, t: (key: string) => string): string {
  if (c.anonymized_at) return t('common.anonymized')
  return [c.first_name, c.last_name].filter(Boolean).join(' ')
}
