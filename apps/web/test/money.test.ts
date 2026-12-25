import { describe, expect, it } from 'vitest'
import { sumAmounts } from '../src/features/deals/money'

describe('částky (Money)', () => {
  it('součet v setinách bez chyb plovoucí čárky', () => {
    expect(sumAmounts(['0.10', '0.20'])).toBe('0.30')
    expect(sumAmounts(['99999999999999.99', '0.01'])).toBe('100000000000000.00')
    expect(sumAmounts(['10.00', '-2.50'])).toBe('7.50')
    expect(sumAmounts([])).toBe('0.00')
  })
})
