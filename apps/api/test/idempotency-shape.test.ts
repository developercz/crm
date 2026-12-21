import { describe, expect, it } from 'vitest'
import { checkOutcome, IdempotencyShapeError, storedHeaders, storedProblem } from '../src/platform/idempotency.js'
import { msg, ProblemError } from '../src/platform/problem.js'

const ok = (ref: { resourceId: string | null; resultIds: Record<string, any> | null }) => () => checkOutcome({ status: 201, headers: {}, ref })

// Tvar hodnot v klíči idempotence: jen identifikátory, kódy a čísla, nikdy volný text (ADR-142).
describe('ověření odkazu v klíči idempotence', () => {
  it('UUID, kódy, čísla a pole UUID projdou', () => {
    expect(ok({ resourceId: '0b9a3c1e-2f4d-4c55-9a8b-7e6d5c4b3a21', resultIds: null })).not.toThrow()
    expect(ok({ resourceId: 'cs-CZ', resultIds: { list: 'deal_loss', updated: 3, ids: ['a1', 'b2'], deal_id: null } })).not.toThrow()
    expect(ok({ resourceId: null, resultIds: { updated: 0 } })).not.toThrow()
  })

  it('text s mezerou nebo zavináčem, záporné a desetinné číslo neprojdou', () => {
    expect(ok({ resourceId: 'Jana Malá', resultIds: null })).toThrow(IdempotencyShapeError)
    expect(ok({ resourceId: 'jana@x.cz', resultIds: null })).toThrow(IdempotencyShapeError)
    expect(ok({ resourceId: 'x', resultIds: { updated: -1 } })).toThrow(IdempotencyShapeError)
    expect(ok({ resourceId: 'x', resultIds: { updated: 1.5 } })).toThrow(IdempotencyShapeError)
    expect(ok({ resourceId: 'x', resultIds: { ids: ['ok', 'ne ok'] } })).toThrow(IdempotencyShapeError)
    expect(ok({ resourceId: 'x', resultIds: { 'klíč s mezerou': 'a' } })).toThrow(IdempotencyShapeError)
  })

  it('problém s parametry ve tvaru kódu projde, s volným textem ne', () => {
    const gates = new ProblemError(409, 'invalid-transition', msg('api.deals.gates_unmet'), [{ field: 'gates', message: msg('api.deals.gate_unmet', { process_type: 'legal_review', required_outcome: 'approved' }) }])
    expect(() => checkOutcome({ status: 409, headers: {}, problem: gates })).not.toThrow()
    const free = new ProblemError(422, 'validation', undefined, [{ field: 'name', message: msg('api.x.y', { value: 'Jana Malá' }) }])
    expect(() => checkOutcome({ status: 422, headers: {}, problem: free })).toThrow(IdempotencyShapeError)
    const field = new ProblemError(422, 'validation', undefined, [{ field: '(tělo)', message: msg('api.x.y') }])
    expect(() => checkOutcome({ status: 422, headers: {}, problem: field })).toThrow(IdempotencyShapeError)
  })

  it('uložený problém se sestaví se stejným typem, klíčem a parametry', () => {
    const p = storedProblem({ kind: 'problem', status: 409, headers: {}, slug: 'invalid-transition', key: 'api.deals.gates_unmet', args: { errors: [{ field: 'gates', key: 'api.deals.gate_unmet', params: { process_type: 'legal_review' } }] } })
    expect(p).toMatchObject({ status: 409, slug: 'invalid-transition', detail: { key: 'api.deals.gates_unmet' }, errors: [{ field: 'gates', message: { key: 'api.deals.gate_unmet', params: { process_type: 'legal_review' } } }] })
  })

  it('ukládají se jen deklarované hlavičky kromě ETag a Idempotent-Replayed', () => {
    expect(storedHeaders(['ETag', 'Location', 'Idempotent-Replayed'], { ETag: '"1"', Location: 'abc', 'X-Other': 'x' })).toEqual({ Location: 'abc' })
    expect(storedHeaders([], { ETag: '"1"' })).toEqual({})
  })
})
