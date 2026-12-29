// Čtení a zápis částek ve formulářích podle jazyka je ve sdíleném balíčku @crm/i18n-runtime (parseAmount, decimalInput).
// Měny obchodu určuje politika allowed_currencies (currencies.ts, ADR-181).

// Součet částek Money.amount v setinách jako celé číslo, bez chyb zaokrouhlení plovoucí čárky. Výsledek je zase ve tvaru Money.amount.
export function sumAmounts(amounts: string[]): string {
  let cents = 0n
  for (const a of amounts) {
    const negative = a.startsWith('-')
    const [whole, frac = '00'] = a.replace('-', '').split('.')
    const value = BigInt(whole!) * 100n + BigInt(frac.padEnd(2, '0').slice(0, 2))
    cents += negative ? -value : value
  }
  const negative = cents < 0n
  const abs = negative ? -cents : cents
  return `${negative ? '-' : ''}${abs / 100n}.${String(abs % 100n).padStart(2, '0')}`
}
