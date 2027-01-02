import { msg, type Msg, type Translate } from '@crm/i18n-runtime'

export { msg, type Msg }

export type FieldError = { field: string; message: Msg }

const BASE = 'https://marketing.example.cz/problems/'

// Chyba ve tvaru application/problem+json podle schématu Problem v kontraktu. Titulek je text klíče api.problem.<slug>,
// type a pole se nepřekládají (ADR-110).
export class ProblemError extends Error {
  constructor(
    readonly status: number,
    readonly slug: string,
    readonly detail?: Msg,
    readonly errors?: FieldError[],
    // Chybějící oprávnění u 403 pro audit odmítnutí, jen názvy bez hodnot.
    readonly missing: string[] = [],
    readonly headers: Record<string, string> = {},
    // Záznam, ke kterému se zapíše audit odmítnutí 403 z obsluhy operace, jinak operace (ADR-149).
    readonly auditEntity: { type: string; id: string } | null = null,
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
  badRequest: (detail?: Msg) => new ProblemError(400, 'bad-request', detail),
  unauthorized: () => new ProblemError(401, 'unauthorized'),
  forbidden: (missing: string[]) => new ProblemError(403, 'forbidden', msg('api.platform.missing_permissions', { permissions: missing }), undefined, missing),
  // Odmítnutí pravidlem nad daty, například schválení stejnou osobou (ADR-269). Aplikace ho zapíše do auditu mimo
  // transakci operace u uvedeného záznamu.
  forbiddenRule: (detail: Msg, entity: { type: string; id: string }) => new ProblemError(403, 'forbidden', detail, undefined, [], {}, entity),
  originNotAllowed: () => new ProblemError(403, 'origin-not-allowed', msg('api.forms.puvod_neni_povolen')),
  notFound: () => new ProblemError(404, 'not-found'),
  conflict: (detail: Msg) => new ProblemError(409, 'conflict', detail),
  preconditionFailed: () => new ProblemError(412, 'precondition-failed'),
  validation: (errors: FieldError[]) => new ProblemError(422, 'validation', undefined, errors),
  rateLimited: (seconds: number) => new ProblemError(429, 'rate-limited', msg('api.platform.limit_prekrocen', { seconds }), undefined, [], { 'Retry-After': String(seconds) }),
  // Deník souhlasů nebo výmazů nepřijal zápis. Změna se nepotvrdí, aby se po obnově ze zálohy neztratila (ADR-243).
  journalUnavailable: () => new ProblemError(503, 'journal-unavailable', msg('api.platform.denik_nedostupny'), undefined, [], { 'Retry-After': '5' }),
}

// Chyba ze cizího systému nebo dočasné selhání při zpracování fronty. Zpráva se zopakuje s odstupem. deferred znamená,
// že volání vůbec neodešlo, protože brána odchozích volání čeká na sdílený limit cizího systému (ADR-324). Fronta pak
// zprávu odloží o retryAfterSeconds a pokus nezapočítá.
export class RetryableError extends Error {
  constructor(
    readonly code: string,
    readonly retryAfterSeconds: number | null = null,
    readonly deferred = false,
  ) {
    super(code)
  }
}

// Trvalé selhání zpracování fronty. Zpráva jde rovnou do dead letter (ADR-135).
export class PermanentError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}
