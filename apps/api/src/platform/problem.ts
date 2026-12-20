// Text chyby jako klíč katalogu textů a parametry ICU (ADR-96, ADR-110). Přeloží se až při odeslání odpovědi.
export type Msg = { key: string; params?: Record<string, string | number> }
export const msg = (key: string, params?: Record<string, unknown>): Msg => ({
  key,
  ...(params ? { params: Object.fromEntries(Object.entries(params).map(([k, v]) => [k, typeof v === 'number' ? v : String(v)])) } : {}),
})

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
  ) {
    super(slug)
  }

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
  forbidden: (missing: string[]) => new ProblemError(403, 'forbidden', msg('api.platform.missing_permissions', { permissions: missing.join(', ') }), undefined, missing),
  // Odmítnutí se nepodařilo zapsat do auditu u operace s povinným auditem (x-audit-denied, ADR-149).
  auditUnavailable: () => new ProblemError(503, 'audit-unavailable'),
  // Oprávnění uživatel má, ale akce mu nepřísluší, například schválení vlastní žádosti.
  notAllowed: (detail: Msg) => new ProblemError(403, 'forbidden', detail),
  notFound: () => new ProblemError(404, 'not-found'),
  // Modul je vypnutý feature flagem nebo kill switchem (ADR-137).
  moduleDisabled: (moduleId: string) => new ProblemError(503, 'module-disabled', msg('api.platform.modul_je_vypnuty', { module: moduleId })),
  conflict: (detail: Msg) => new ProblemError(409, 'conflict', detail),
  invalidTransition: (detail: Msg) => new ProblemError(409, 'invalid-transition', detail),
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
