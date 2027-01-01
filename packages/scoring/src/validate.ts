import { checkCondition, DEFAULT_LIMITS, personalValueFilters, type ConditionField, type Limits } from '@crm/conditions'
import { CRM_EVENTS, LIMITS, RULE_LEAD_STATUSES, SCORING_EVENTS, UUID_PATTERN, filterKeys, type RuleDefinition } from './model.js'

// Statická kontrola pravidla bodů (ADR-310). Stejnou funkci volá API po validaci schématem kontraktu a web před
// uložením, takže chyba má v obou stejnou cestu (definition.filter.lead_statuses) a stejný text. Kód chyby je přípona
// klíče textu api.scoring.<kód>, chyby podmínek mají předponu condition: a texty api.conditions.<kód> společné se
// segmenty a řadami. Existenci formuláře ověří jen API, web ho vybírá ze seznamu.

export type Issue = { path: string; code: string; params?: Record<string, string | number> }

export type ValidateRuleOptions = {
  // Politika score_open_max_points. Otevření je jen orientační signál, rozhoduje se podle kliků (rozhodnutí vlastníka
  // k ADR-292 až ADR-299), proto body za otevření omezuje politika s výchozí hodnotou nula.
  openMaxPoints: number
  // Pole segmentů pro podmínku pravidla (ADR-282). null kontrolu podmínky vypne (vyhodnocení uloženého pravidla,
  // změna polí pravidlo nemění a chybějící pole se vyhodnotí jako prázdné).
  conditionFields: readonly (ConditionField & { personal?: boolean })[] | null
  conditionLimits?: Limits
  // Je připojený konektor CRM? Pravidla signálů CRM bez něj nejdou. null neznámo (web), kontrola se vynechá.
  crmAvailable?: boolean | null
}

export const CONDITION_CODE_PREFIX = 'condition:'
export const issueMessageKey = (code: string) => (code.startsWith(CONDITION_CODE_PREFIX) ? `api.conditions.${code.slice(CONDITION_CODE_PREFIX.length)}` : `api.scoring.${code}`)

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isInt = (v: unknown, min: number, max: number) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max

export function validateRule(value: unknown, options: ValidateRuleOptions, prefix = 'definition'): Issue[] {
  const issues: Issue[] = []
  const add = (path: string, code: string, params?: Issue['params']) => issues.push(params ? { path, code, params } : { path, code })
  if (!isObject(value)) return [{ path: prefix, code: 'neplatna_struktura' }]
  const def = value as Partial<RuleDefinition> & Record<string, unknown>

  const eventOk = (SCORING_EVENTS as readonly unknown[]).includes(def.event)
  if (!eventOk) add(`${prefix}.event`, 'neplatna_udalost')
  else if (options.crmAvailable === false && (CRM_EVENTS as readonly unknown[]).includes(def.event)) add(`${prefix}.event`, 'crm_neni_pripojeno')

  const points = def.points
  const pointsOk = isInt(points, -LIMITS.points, LIMITS.points) && points !== 0
  if (!pointsOk) add(`${prefix}.points`, 'neplatne_body', { max: LIMITS.points })
  else if (def.event === 'email_open' && (points as number) > options.openMaxPoints) add(`${prefix}.points`, 'otevreni_nad_strop', { max: options.openMaxPoints })

  if (!isObject(def.filter)) add(`${prefix}.filter`, 'neplatna_struktura')
  else if (eventOk) {
    const allowed = filterKeys(def.event as RuleDefinition['event'])
    for (const k of Object.keys(def.filter)) if (!(allowed as string[]).includes(k)) add(`${prefix}.filter.${k}`, 'nadbytecna_hodnota')
    const f = def.filter
    if (def.event === 'form_confirmed' && f.form_id !== undefined && f.form_id !== null && !(typeof f.form_id === 'string' && UUID_PATTERN.test(f.form_id))) add(`${prefix}.filter.form_id`, 'neplatna_hodnota')
    if (def.event === 'crm_lead_status') {
      const v = f.lead_statuses
      if (!Array.isArray(v)) add(`${prefix}.filter.lead_statuses`, 'vyberte_stav_leadu')
      else if (!v.length) add(`${prefix}.filter.lead_statuses`, 'vyberte_stav_leadu')
      else if (new Set(v).size !== v.length) add(`${prefix}.filter.lead_statuses`, 'neplatna_hodnota')
      else v.forEach((s, i) => {
        if (!(RULE_LEAD_STATUSES as readonly unknown[]).includes(s)) add(`${prefix}.filter.lead_statuses.${i}`, 'neplatna_hodnota')
      })
    }
    if (def.event === 'crm_activity' && !['inbound', 'outbound', 'any'].includes(f.direction as string)) add(`${prefix}.filter.direction`, 'neplatna_hodnota')
  }

  if (def.cap !== null && def.cap !== undefined) {
    const cap = def.cap as unknown
    if (!isObject(cap) || !isInt(cap.points, 1, LIMITS.capPoints) || !isInt(cap.days, 1, LIMITS.capDays)) add(`${prefix}.cap`, 'neplatny_strop', { max_points: LIMITS.capPoints, max_days: LIMITS.capDays })
    else if (pointsOk && (points as number) < 0) add(`${prefix}.cap`, 'strop_jen_pro_kladne_body')
    else if (pointsOk && (cap.points as number) < (points as number)) add(`${prefix}.cap.points`, 'strop_mensi_nez_body')
  } else if (def.cap === undefined) add(`${prefix}.cap`, 'neplatna_struktura')

  if (def.condition === undefined) add(`${prefix}.condition`, 'neplatna_struktura')
  else if (def.condition !== null && options.conditionFields) {
    const path = `${prefix}.condition`
    const errors = checkCondition(def.condition, options.conditionFields, options.conditionLimits ?? DEFAULT_LIMITS, path, { previous: false })
    const all = errors.length ? errors : personalValueFilters(def.condition, options.conditionFields, path)
    for (const e of all) add(e.path, `${CONDITION_CODE_PREFIX}${e.code}`, e.params as Issue['params'])
  }
  return issues
}
