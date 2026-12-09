import { describe, expect, it } from 'vitest'
import { toCsv } from '../src/components/csv'

describe('export CSV (UX 5)', () => {
  it('středník, uvozovky, značka UTF-8 a ochrana proti vzorcům', () => {
    const csv = toCsv(
      ['Název', 'Poznámka'],
      [
        ['Alfa; s.r.o.', 'řekl "ano"'],
        ['=SUM(A1)', '-5'],
      ],
    )
    expect(csv).toBe('\ufeffNázev;Poznámka\r\n"Alfa; s.r.o.";"řekl ""ano"""\r\n\'=SUM(A1);\'-5\r\n')
  })

  it('tabulátor a CR na začátku buňky dostanou apostrof (OWASP)', () => {
    expect(toCsv(['A'], [['\t=1+1'], ['\r=1+1']])).toBe('\ufeffA\r\n\'\t=1+1\r\n"\'\r=1+1"\r\n')
  })
})
