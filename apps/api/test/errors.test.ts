import { describe, expect, it } from 'vitest'
import { errorCode, inboxError, INBOX_ERROR_PATTERN } from '../src/platform/errors.js'

const ATTEMPT = '0b9a3c1e-2f4d-4c55-9a8b-7e6d5c4b3a21'

// Hodnota inbox.last_error bez osobních údajů (ADR-142).
describe('chyba odběratele pro inbox', () => {
  it('chyba Postgresu dá DatabaseError a SQLSTATE bez hodnot řádku', () => {
    const err = Object.assign(new Error('duplicate key value violates unique constraint, Key (email)=(jana@x.cz)'), { code: '23505', detail: 'Key (email)=(jana@x.cz) already exists.' })
    expect(inboxError(err, ATTEMPT)).toBe(`DatabaseError:23505:${ATTEMPT}`)
  })

  it('chyba s kódem dá název třídy a kód', () => {
    class StorageError extends Error {
      override name = 'StorageError'
      code = 'NoSuchKey'
    }
    expect(inboxError(new StorageError('soubor Jana Malá.pdf chybí'), ATTEMPT)).toBe(`StorageError:NoSuchKey:${ATTEMPT}`)
  })

  it('text plný osobních údajů se neuloží, kód je handler_error', () => {
    const value = inboxError(new Error('Jana Malá, jana@x.cz, +420601123456'), ATTEMPT)
    expect(value).toBe(`Error:handler_error:${ATTEMPT}`)
    expect(INBOX_ERROR_PATTERN.test(value)).toBe(true)
  })

  it('nepovolené znaky v názvu třídy a kódu nahradí náhradní hodnota', () => {
    const err = Object.assign(new Error('x'), { name: 'Chyba Jana', code: 'kód s mezerou' })
    expect(inboxError(err, ATTEMPT)).toBe(`Error:handler_error:${ATTEMPT}`)
    expect(inboxError('Jana Malá', ATTEMPT)).toBe(`Error:handler_error:${ATTEMPT}`)
    expect(inboxError(null, ATTEMPT)).toBe(`Error:handler_error:${ATTEMPT}`)
  })

  it('kód účastníka výmazu má vlastní náhradní hodnotu', () => {
    expect(errorCode(new Error('Jana'))).toBe('module_error')
    expect(errorCode({ code: '40001' })).toBe('40001')
  })
})
