import { useRef, useState } from 'react'
import type { RuleOperation } from '@crm/conditions'
import type { CustomFieldEntity } from '../../api/types'
import { useI18n } from '../../i18n/I18n'
import { useRecordFields, useRuleSet } from './hooks'
import { afterWrite, ruleErrors } from './model'

// Okamžitá zpětná vazba validačních pravidel ve formuláři (ADR-200). Stejný kód jazyka podmínek jako API vyhodnotí aktivní
// pravidla nad stavem formuláře bez dotazu na server. Chyby mají stejné cesty a texty jako 422 z API. Po první chybě se
// pravidla vyhodnocují při každé změně formuláře, takže chyba zmizí hned po opravě. Rozhoduje vždy API.
export function useRuleCheck(entity: CustomFieldEntity, operation: RuleOperation, before: Record<string, unknown> | null) {
  const { locale } = useI18n()
  const set = useRuleSet(entity)
  const fields = useRecordFields(entity)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const evaluate = (payload: Record<string, unknown>) => ruleErrors(set.data, fields.data?.fields, operation, before, afterWrite(before, payload), locale)
  return {
    errors,
    // Vrací true, když zápis pravidla nepoužijí, jinak ukáže chyby u polí a vrátí false.
    check(payload: Record<string, unknown>): boolean {
      const found = evaluate(payload)
      setErrors(found)
      return !Object.keys(found).length
    },
    // Znovu vyhodnotí po změně formuláře, jen pokud už chyby ukazuje.
    recheck(payload: Record<string, unknown> | null) {
      if (!Object.keys(errors).length || !payload) return
      setErrors(evaluate(payload))
    },
  }
}

// Chyby formuláře se stejnou identitou, dokud se obsah nezmění. Form z React Aria při nové identitě validationErrors
// znovu ukáže chybu ze serveru, kterou uživatel už opravil, takže nový objekt při každém vykreslení by opravu zablokoval.
export function useStableErrors(errors: Record<string, string>): Record<string, string> {
  const ref = useRef(errors)
  if (JSON.stringify(ref.current) !== JSON.stringify(errors)) ref.current = errors
  return ref.current
}
