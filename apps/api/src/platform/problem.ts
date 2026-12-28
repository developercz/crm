// Text chyby jako klíč katalogu textů a parametry ICU (ADR-96, ADR-110). Přeloží se až při odeslání odpovědi.
// Číslo zůstává číslem a seznam polem, aby je překlad naformátoval podle jazyka uživatele (Intl.ListFormat),
// ne pevným oddělovačem v kódu.
export type MsgParam = string | number | string[]
export type Msg = { key: string; params?: Record<string, MsgParam> }
export const msg = (key: string, params?: Record<string, unknown>): Msg => ({
  key,
  ...(params ? { params: Object.fromEntries(Object.entries(params).map(([k, v]) => [k, typeof v === 'number' ? v : Array.isArray(v) ? v.map(String) : String(v)])) } : {}),
})

// Parametry pro IntlMessageFormat: seznam jako výčet v jazyce překladu (cs „a, b a c“, en „a, b, and c“).
export function icuParams(params: Msg['params'], locale: string): Record<string, string | number> {
  if (!params) return {}
  let list: Intl.ListFormat | undefined
  return Object.fromEntries(Object.entries(params).map(([k, v]) => [k, Array.isArray(v) ? (list ??= new Intl.ListFormat(locale, { type: 'conjunction' })).format(v) : v]))
}

export type FieldError = { field: string; message: Msg }
export type Translate = (m: Msg) => string

const BASE = 'https://crm.example.cz/problems/'

// Chyba ve formátu application/problem+json podle schématu Problem v kontraktu.
// Titulek je text klíče api.problem.<slug>, type a pole se nepřekládají.
export class ProblemError extends Error {
  constructor(
    readonly status: number,
    readonly slug: string,
    readonly detail?: Msg,
    readonly errors?: FieldError[],
    // Chybějící oprávnění z katalogu u 403 pro audit odmítnutí (ADR-149), jen názvy bez hodnot.
    readonly missing: string[] = [],
    // Hlavičky odpovědi s chybou, například Retry-After u 429 a 503 upstream-throttled (ADR-163).
    readonly headers: Record<string, string> = {},
  ) {
    super(slug)
  }

  // Odmítnutí už je v auditu, platforma ho nezapíše podruhé (ADR-149).
  audited = false

  get title(): Msg {
    return msg(`api.problem.${this.slug.replaceAll('-', '_')}`)
  }

  toBody(t: Translate, instance?: string) {
    return {
      type: BASE + this.slug,
      title: t(this.title),
      status: this.status,
      ...(this.detail ? { detail: t(this.detail) } : {}),
      ...(instance ? { instance } : {}),
      ...(this.errors?.length ? { errors: this.errors.map((e) => ({ field: e.field, message: t(e.message) })) } : {}),
    }
  }
}

export const problems = {
  unauthorized: () => new ProblemError(401, 'unauthorized'),
  forbidden: (missing: string[]) => new ProblemError(403, 'forbidden', msg('api.platform.missing_permissions', { permissions: missing }), undefined, missing),
  // Odmítnutí se nepodařilo zapsat do auditu u operace s povinným auditem (x-audit-denied, ADR-149).
  auditUnavailable: () => new ProblemError(503, 'audit-unavailable'),
  // Oprávnění uživatel má, ale akce mu nepřísluší, například schválení vlastní žádosti.
  notAllowed: (detail: Msg) => new ProblemError(403, 'forbidden', detail),
  notFound: () => new ProblemError(404, 'not-found'),
  // Modul je vypnutý feature flagem nebo kill switchem (ADR-137).
  moduleDisabled: (moduleId: string) => new ProblemError(503, 'module-disabled', msg('api.platform.modul_je_vypnuty', { module: moduleId })),
  // Překročená kvóta uživatele nebo denní strop operace (ADR-163). Jen Retry-After, bez názvu kvóty a hodnot limitu.
  rateLimited: (seconds: number) => new ProblemError(429, 'rate-limited', msg('api.platform.limit_prekrocen', { seconds }), undefined, [], { 'Retry-After': String(seconds) }),
  // Externí systém nebo jeho limit nedovolil volání v požadavku uživatele do horní meze čekání (ADR-163).
  upstreamThrottled: (seconds: number) => new ProblemError(503, 'upstream-throttled', msg('api.platform.externi_system_pretizen', { seconds }), undefined, [], { 'Retry-After': String(seconds) }),
  conflict: (detail: Msg) => new ProblemError(409, 'conflict', detail),
  invalidTransition: (detail: Msg) => new ProblemError(409, 'invalid-transition', detail),
  // Zápis, který by k anonymizovanému kontaktu nebo leadu připojil nové údaje (ADR-170). Jeden typ pro všechny moduly,
  // aby ho klient poznal bez čtení textu. Stav subjektu zjišťuje jeho vlastník se sdíleným zámkem řádku v transakci zápisu.
  subjectAnonymized: (detail: Msg) => new ProblemError(409, 'subject-anonymized', detail),
  preconditionFailed: () => new ProblemError(412, 'precondition-failed'),
  preconditionRequired: () => new ProblemError(428, 'precondition-required'),
  validation: (errors: FieldError[]) => new ProblemError(422, 'validation', undefined, errors),
  idempotencyMismatch: () => new ProblemError(422, 'idempotency-key-reused'),
  idempotencyInProgress: () => new ProblemError(409, 'idempotency-in-progress'),
}

// Jazyk odpovědi a překlad textů (ADR-96). Přihlášený dostane effective_locale, bez přihlášení se použije
// Accept-Language, pokud míří na zapnutý jazyk, jinak výchozí jazyk firmy.
export type Localization = {
  locale(userId: string | null, acceptLanguage?: string): Promise<string>
  translator(locale: string): Promise<Translate>
}
