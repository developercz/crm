import { describe, expect, it } from 'vitest'
import { logError } from '../src/platform/errors.js'

// Chyba v logu nesmí nést osobní údaje z řádku databáze (ADR-128).
describe('serializace chyb do logu', () => {
  it('z chyby Postgresu zůstane kód a jména objektů, hodnoty řádku ne', () => {
    const err = Object.assign(new Error('new row for relation "contacts" violates check constraint "contacts_phone_check"'), {
      code: '23514',
      detail: 'Failing row contains (1, Jana, Malá, jana@x.cz, 601 123 456).',
      where: 'SQL function',
      schema: 'core',
      table: 'contacts',
      constraint: 'contacts_phone_check',
    })
    const out = logError(err)
    expect(out).toMatchObject({
      type: 'DatabaseError',
      message: 'SQLSTATE 23514',
      code: '23514',
      schema: 'core',
      table: 'contacts',
      constraint: 'contacts_phone_check',
    })
    expect(out.stack).not.toContain('violates')
    expect(JSON.stringify(out)).not.toMatch(/Jana|Malá|jana@x\.cz|601/)
  })

  it('chyba aplikace má zprávu a zásobník', () => {
    const out = logError(new TypeError('x is undefined'))
    expect(out).toMatchObject({ type: 'TypeError', message: 'x is undefined' })
    expect(out.stack).toContain('TypeError')
  })
})
