// Telefon v kontraktu je E.164 bez mezer (+420602123456). Formulář přijme mezery, pomlčky a závorky a odstraní je.
export function normalizePhone(input: string): string | null {
  const s = input.replace(/[\s\-(). ]/g, '')
  if (!s) return ''
  return /^\+\d{6,15}$/.test(s) ? s : null
}
