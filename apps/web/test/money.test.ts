import { describe, expect, it } from 'vitest'
import { parseAmount, sumAmounts } from '../src/features/deals/money'

describe('částky (Money)', () => {
  it('součet v setinách bez chyb plovoucí čárky', () => {
    expect(sumAmounts(['0.10', '0.20'])).toBe('0.30')
    expect(sumAmounts(['99999999999999.99', '0.01'])).toBe('100000000000000.00')
    expect(sumAmounts(['10.00', '-2.50'])).toBe('7.50')
    expect(sumAmounts([])).toBe('0.00')
  })
  it('vstup z formuláře s mezerami a desetinnou čárkou', () => {
    expect(parseAmount('12 500,5')).toBe('12500.50')
    expect(parseAmount('1,234')).toBeNull()
  })
})
