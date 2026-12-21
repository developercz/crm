// Převod hodnot zdroje do tvaru, který vyžadují schémata CRM (zadání C6, N-i). Hodnota, kterou převést nejde,
// se vynechá a běh zapíše problém bez hodnoty.

// Telefon na E.164. Mezinárodní předvolba 00 se převede na +, číslo bez předvolby dostane předvolbu z parametru běhu.
export function toE164(raw: string | null, prefix: string): string | null {
  if (!raw) return null
  let s = raw.replace(/[\s\-().\/]/g, '')
  if (s.startsWith('00')) s = `+${s.slice(2)}`
  if (!s.startsWith('+')) s = prefix + s.replace(/^0+/, '')
  return /^\+[0-9]{6,15}$/.test(s) ? s : null
}

export function normalizeEmail(raw: string | null): string | null {
  if (!raw) return null
  const e = raw.trim().toLowerCase()
  return e.length <= 254 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) ? e : null
}

// IČO má osm číslic, mezery se ignorují.
export function normalizeIco(raw: string | null): string | null {
  if (!raw) return null
  const s = raw.replace(/\s/g, '')
  return /^\d{8}$/.test(s) ? s : null
}

// Částka zdroje na dvě desetinná místa, zaokrouhlení poloviny nahoru. Prázdná částka je nula. Záporná nebo neplatná null.
export function toAmount(raw: string | null): string | null {
  if (raw === null || raw.trim() === '') return '0.00'
  const m = /^(\d+)(?:\.(\d+))?$/.exec(raw.trim())
  if (!m) return null
  const frac = (m[2] ?? '').padEnd(3, '0')
  let cents = BigInt(m[1]!) * 100n + BigInt(frac.slice(0, 2))
  if (Number(frac[2]) >= 5) cents += 1n
  return `${cents / 100n}.${(cents % 100n).toString().padStart(2, '0')}`
}

// Úryvek bez značek HTML a nadbytečných mezer, nejvýš max znaků. Plné tělo se neukládá (ADR-27).
export function snippet(raw: string | null, max: number): string | null {
  if (!raw) return null
  const t = raw
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()
  if (!t) return null
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}
