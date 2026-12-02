export type FieldError = { field: string; message: string }

const BASE = 'https://crm.example.cz/problems/'

// Chyba ve formátu application/problem+json podle schématu Problem v kontraktu.
export class ProblemError extends Error {
  constructor(
    readonly status: number,
    readonly slug: string,
    readonly title: string,
    readonly detail?: string,
    readonly errors?: FieldError[],
  ) {
    super(title)
  }

  toBody(instance?: string) {
    return {
      type: BASE + this.slug,
      title: this.title,
      status: this.status,
      ...(this.detail ? { detail: this.detail } : {}),
      ...(instance ? { instance } : {}),
      ...(this.errors?.length ? { errors: this.errors } : {}),
    }
  }
}

export const problems = {
  unauthorized: () => new ProblemError(401, 'unauthorized', 'Chybějící nebo neplatný token'),
  forbidden: (missing: string[]) =>
    new ProblemError(403, 'forbidden', 'Nedostatečná oprávnění', `Chybí oprávnění: ${missing.join(', ')}`),
  notFound: () => new ProblemError(404, 'not-found', 'Záznam neexistuje nebo k němu nemáte přístup'),
  conflict: (detail: string) => new ProblemError(409, 'conflict', 'Konflikt', detail),
  invalidTransition: (detail: string) => new ProblemError(409, 'invalid-transition', 'Přechod stavu není povolen', detail),
  preconditionFailed: () => new ProblemError(412, 'precondition-failed', 'Verze neodpovídá If-Match'),
  preconditionRequired: () => new ProblemError(428, 'precondition-required', 'Změna existujícího záznamu vyžaduje If-Match'),
  validation: (errors: FieldError[]) => new ProblemError(422, 'validation', 'Neplatný požadavek', undefined, errors),
  idempotencyMismatch: () =>
    new ProblemError(422, 'idempotency-key-reused', 'Idempotency-Key byl použit s jiným požadavkem'),
  idempotencyInProgress: () =>
    new ProblemError(409, 'idempotency-in-progress', 'Požadavek se stejným Idempotency-Key se právě zpracovává'),
}
