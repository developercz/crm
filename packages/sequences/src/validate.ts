import { checkCondition, DEFAULT_LIMITS, personalValueFilters, type ConditionField, type Limits } from '@crm/conditions'
import { LEAD_STATUSES, LIMITS, PURPOSE_KEY_PATTERN, STEP_ID_PATTERN, TRIGGER_TYPES, UUID_PATTERN, WAIT_EVENTS, durationMinutes, type Definition, type Duration } from './model.js'
import { walk } from './tree.js'

// Statická kontrola definice řady (ADR-300). Stejnou funkci volá API po validaci schématem kontraktu a web před
// uložením, takže chyba má v obou stejnou cestu (draft.steps.2.then.0.template_id) a stejný text. Kód chyby je přípona
// klíče textu api.sequences.<kód>, chyby podmínek mají předponu condition: a texty api.conditions.<kód> společné se
// segmenty. Existenci odkazovaných šablon, segmentů a formulářů ověří jen API, web je nezná.

export type Issue = { path: string; code: string; params?: Record<string, string | number> }

export type ValidateOptions = {
  // Politika sequence_max_steps.
  maxSteps: number
  // Pole segmentů pro podmínky větví a cíle (ADR-282). null kontrolu podmínek vypne (engine nad publikovanou verzí,
  // změna polí verzi nemění a chybějící pole se vyhodnotí jako prázdné).
  conditionFields: readonly (ConditionField & { personal?: boolean })[] | null
  conditionLimits?: Limits
  // Publikovaná verze musí mít u každého e-mailu připnutou verzi šablony (ADR-301).
  requireVersions?: boolean
  // Je připojený konektor CRM? Spouštěče a kroky CRM bez něj nejdou. null neznámo (web), kontrola se vynechá.
  crmAvailable?: boolean | null
}

export const CONDITION_CODE_PREFIX = 'condition:'
export const issueMessageKey = (code: string) => (code.startsWith(CONDITION_CODE_PREFIX) ? `api.conditions.${code.slice(CONDITION_CODE_PREFIX.length)}` : `api.sequences.${code}`)

const FORBIDDEN_IN_LINE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isInt = (v: unknown, min: number, max: number) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max

export function validateDefinition(value: unknown, options: ValidateOptions, prefix = 'draft'): Issue[] {
  const issues: Issue[] = []
  const add = (path: string, code: string, params?: Issue['params']) => issues.push(params ? { path, code, params } : { path, code })
  if (!isObject(value)) return [{ path: prefix, code: 'neplatna_struktura' }]
  const def = value as Partial<Definition> & Record<string, unknown>

  if (typeof def.purpose_key !== 'string' || !PURPOSE_KEY_PATTERN.test(def.purpose_key)) add(`${prefix}.purpose_key`, 'neplatny_ucel')
  if (def.reentry !== 'never' && def.reentry !== 'after_exit') add(`${prefix}.reentry`, 'neplatna_hodnota')

  const exit = def.exit
  let exitOnReply = false
  if (!isObject(exit)) add(`${prefix}.exit`, 'neplatna_struktura')
  else {
    if (typeof exit.on_reply !== 'boolean') add(`${prefix}.exit.on_reply`, 'neplatna_hodnota')
    exitOnReply = exit.on_reply === true
    leadStatuses(exit.on_lead_statuses, `${prefix}.exit.on_lead_statuses`, add, true)
  }

  checkTrigger(def.trigger, `${prefix}.trigger`, options, add)

  const conditionLimits = options.conditionLimits ?? DEFAULT_LIMITS
  const condition = (c: unknown, path: string) => {
    if (!options.conditionFields) return
    const errors = checkCondition(c, options.conditionFields, conditionLimits, path, { previous: false })
    const all = errors.length ? errors : personalValueFilters(c, options.conditionFields, path)
    for (const e of all) add(e.path, `${CONDITION_CODE_PREFIX}${e.code}`, e.params as Issue['params'])
  }
  if (def.goal !== null && def.goal !== undefined) condition(def.goal, `${prefix}.goal`)
  else if (def.goal === undefined) add(`${prefix}.goal`, 'neplatna_struktura')

  if (!Array.isArray(def.steps)) {
    add(`${prefix}.steps`, 'neplatna_struktura')
    return issues
  }
  if (!def.steps.length) add(`${prefix}.steps`, 'zadne_kroky')
  const located = walk(def as Definition, `${prefix}.steps`)
  if (located.length > options.maxSteps) add(`${prefix}.steps`, 'prilis_mnoho_kroku', { max: options.maxSteps })
  const ids = new Set<string>()
  for (const l of located) {
    const step = l.step as unknown
    const path = l.path
    if (!isObject(step)) {
      add(path, 'neplatna_struktura')
      continue
    }
    if (typeof step.id !== 'string' || !STEP_ID_PATTERN.test(step.id)) add(`${path}.id`, 'neplatne_id_kroku')
    else if (ids.has(step.id)) add(`${path}.id`, 'id_kroku_dvakrat')
    else ids.add(step.id)
    if (l.depth >= LIMITS.depth) add(path, 'prilis_hluboke_vetveni', { max: LIMITS.depth })
    // Krok za krokem konec by nikdy neproběhl.
    if (l.index > 0 && (l.list[l.index - 1] as { kind?: unknown } | undefined)?.kind === 'exit') add(path, 'krok_za_koncem')
    switch (step.kind) {
      case 'email':
        if (!isUuid(step.template_id)) add(`${path}.template_id`, 'chybi_sablona')
        if (step.template_version !== null && !isInt(step.template_version, 1, 1_000_000)) add(`${path}.template_version`, 'neplatna_hodnota')
        else if (step.template_version === null && options.requireVersions) add(`${path}.template_version`, 'chybi_verze_sablony')
        if (step.reply_to !== 'owner' && step.reply_to !== 'none') add(`${path}.reply_to`, 'neplatna_hodnota')
        break
      case 'wait':
        duration(step.duration, `${path}.duration`, add)
        break
      case 'wait_event':
        if (!(WAIT_EVENTS as readonly unknown[]).includes(step.event)) add(`${path}.event`, 'neplatna_udalost')
        else if (step.event === 'lead_status') {
          if (options.crmAvailable === false) add(`${path}.event`, 'crm_neni_pripojeno')
          leadStatuses(step.lead_statuses, `${path}.lead_statuses`, add, false)
        } else if (step.event === 'form_submitted') {
          if (!isUuid(step.form_id)) add(`${path}.form_id`, 'chybi_formular')
        } else {
          if (options.crmAvailable === false) add(`${path}.event`, 'crm_neni_pripojeno')
          // Odpověď by běh ukončila dřív, než by ji čekání vidělo (ADR-304).
          if (exitOnReply) add(`${path}.event`, 'odpoved_ukoncuje_radu')
        }
        if (step.event !== 'lead_status' && step.lead_statuses !== undefined) add(`${path}.lead_statuses`, 'nadbytecna_hodnota')
        if (step.event !== 'form_submitted' && step.form_id !== undefined) add(`${path}.form_id`, 'nadbytecna_hodnota')
        duration(step.timeout, `${path}.timeout`, add)
        if (step.on_timeout !== 'continue' && step.on_timeout !== 'exit') add(`${path}.on_timeout`, 'neplatna_hodnota')
        break
      case 'branch':
        condition(step.condition, `${path}.condition`)
        if (!Array.isArray(step.then)) add(`${path}.then`, 'neplatna_struktura')
        if (!Array.isArray(step.else)) add(`${path}.else`, 'neplatna_struktura')
        break
      case 'crm_task':
        if (options.crmAvailable === false) add(path, 'crm_neni_pripojeno')
        text(step.title, `${path}.title`, LIMITS.title, add)
        duration(step.due_in, `${path}.due_in`, add, true)
        break
      case 'crm_activity':
        if (options.crmAvailable === false) add(path, 'crm_neni_pripojeno')
        text(step.subject, `${path}.subject`, LIMITS.subject, add)
        break
      case 'score':
        if (!isInt(step.points, -LIMITS.scorePoints, LIMITS.scorePoints) || step.points === 0) add(`${path}.points`, 'neplatne_body', { max: LIMITS.scorePoints })
        break
      case 'exit':
        break
      default:
        add(`${path}.kind`, 'neznamy_krok')
    }
  }
  return issues
}

function checkTrigger(t: unknown, path: string, options: ValidateOptions, add: (path: string, code: string, params?: Issue['params']) => void) {
  if (!isObject(t) || !(TRIGGER_TYPES as readonly unknown[]).includes(t.type)) return add(`${path}.type`, 'neplatny_spoustec')
  switch (t.type) {
    case 'segment_entry':
      if (!isUuid(t.segment_id)) add(`${path}.segment_id`, 'chybi_segment')
      if (typeof t.include_existing !== 'boolean') add(`${path}.include_existing`, 'neplatna_hodnota')
      break
    case 'form_submitted':
      if (!isUuid(t.form_id)) add(`${path}.form_id`, 'chybi_formular')
      break
    case 'crm_lead_status':
      if (options.crmAvailable === false) add(`${path}.type`, 'crm_neni_pripojeno')
      leadStatuses(t.statuses, `${path}.statuses`, add, false)
      break
    case 'crm_activity':
      if (options.crmAvailable === false) add(`${path}.type`, 'crm_neni_pripojeno')
      if (!['inbound', 'outbound', 'any'].includes(t.direction as string)) add(`${path}.direction`, 'neplatna_hodnota')
      break
    default:
      break
  }
}

const isUuid = (v: unknown) => typeof v === 'string' && UUID_PATTERN.test(v)

function leadStatuses(v: unknown, path: string, add: (path: string, code: string) => void, allowEmpty: boolean) {
  if (!Array.isArray(v)) return add(path, 'neplatna_hodnota')
  if (!v.length && !allowEmpty) return add(path, 'vyberte_stav_leadu')
  if (new Set(v).size !== v.length) return add(path, 'neplatna_hodnota')
  v.forEach((s, i) => {
    if (!(LEAD_STATUSES as readonly unknown[]).includes(s)) add(`${path}.${i}`, 'neplatna_hodnota')
  })
}

// Doba aspoň jedna minuta a nejvýš 365 dní. Termín úkolu smí být i hned (nula).
function duration(v: unknown, path: string, add: (path: string, code: string) => void, allowZero = false) {
  if (!isObject(v) || !isInt(v.days, 0, 365) || !isInt(v.hours, 0, 23) || !isInt(v.minutes, 0, 59)) return add(path, 'neplatna_doba')
  const m = durationMinutes(v as Duration)
  if ((!allowZero && m < 1) || m > LIMITS.maxDurationMinutes) add(path, 'neplatna_doba')
}

function text(v: unknown, path: string, max: number, add: (path: string, code: string, params?: Issue['params']) => void) {
  if (typeof v !== 'string' || !v.trim()) return add(path, 'prazdny_text')
  if (v.length > max) return add(path, 'text_je_dlouhy', { max })
  if (FORBIDDEN_IN_LINE.test(v)) add(path, 'nepovoleny_znak')
}
