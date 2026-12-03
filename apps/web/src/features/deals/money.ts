// Částka z formuláře do tvaru kontraktu Money.amount (^\d+\.\d{2}$). Přijme mezery jako oddělovače tisíců
// a desetinnou čárku nebo tečku. Počítá s řetězcem, ne s číslem, aby se neztratila přesnost.
export function parseAmount(input: string): string | null {
  const s = input.replace(/[\s  ]/g, '')
  const m = /^(\d+)(?:[.,](\d{1,2}))?$/.exec(s)
  if (!m) return null
  return `${m[1]!.replace(/^0+(?=\d)/, '')}.${(m[2] ?? '').padEnd(2, '0')}`
}

// Částka z API pro pole formuláře v zápisu jazyka uživatele, bez symbolu měny.
export function amountForInput(amount: string, locale: string): string {
  const [whole, cents] = amount.split('.')
  const sep = new Intl.NumberFormat(locale).formatToParts(1.5).find((p) => p.type === 'decimal')?.value ?? '.'
  return `${whole}${sep}${cents}`
}

export const CURRENCIES = ['CZK', 'EUR'] as const
