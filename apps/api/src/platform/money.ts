// Peníze jako řetězec s dvěma desetinnými místy a měna, výpočty v haléřích přes BigInt bez zaokrouhlovacích chyb.
export type Money = { amount: string; currency: string }

export function toCents(amount: string | number): bigint {
  const s = typeof amount === 'number' ? amount.toFixed(2) : amount
  const m = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(s.trim())
  if (!m) throw new Error(`Neplatná částka ${s}`)
  const cents = BigInt(m[2]!) * 100n + BigInt((m[3] ?? '').padEnd(2, '0'))
  return m[1] ? -cents : cents
}

export function fromCents(cents: bigint): string {
  const sign = cents < 0n ? '-' : ''
  const abs = cents < 0n ? -cents : cents
  return `${sign}${abs / 100n}.${(abs % 100n).toString().padStart(2, '0')}`
}

export function money(amount: string | number, currency: string): Money {
  return { amount: fromCents(toCents(amount)), currency }
}

// Sleva proti částce před slevou v procentech na dvě desetinná místa. Záporná znamená přirážku (ADR-81).
export function discountPercent(listCents: bigint, amountCents: bigint): number | null {
  if (listCents <= 0n) return null
  const basisPoints = ((listCents - amountCents) * 10000n) / listCents
  return Number(basisPoints) / 100
}
