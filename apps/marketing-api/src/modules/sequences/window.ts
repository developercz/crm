import { zonedInput, zonedInstant } from '@crm/i18n-runtime'

// Okno odesílání e-mailů řad v pásmu tenanta (ADR-303, politika sequence_send_window). Dny podle ISO 8601, 1 pondělí
// až 7 neděle, konec 24:00 znamená do půlnoci. Neexistující místní čas začátku při přechodu na letní čas posune
// zonedInstant o délku přechodu stejně jako plánování kampaní (ADR-285).

export type SendWindow = { weekdays: number[]; start: string; end: string }

const isoWeekday = (date: string) => {
  const d = new Date(`${date}T00:00:00Z`).getUTCDay()
  return d === 0 ? 7 : d
}
const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)

// Začátek nejbližšího okna, nebo null, když je okamžik v okně. Okno s koncem před začátkem nikdy neotevře (politiku
// s takovou hodnotou nastavení odmítne), funkce pak vrátí null jen pro den bez okna a kód volajícího ji nepoužije.
export function nextWindowStart(now: Date, w: SendWindow, timeZone: string): Date | null {
  const local = zonedInput(now, timeZone)
  const date = local.slice(0, 10)
  const hm = local.slice(11, 16)
  if (w.weekdays.includes(isoWeekday(date)) && hm >= w.start && hm < w.end) return null
  for (let offset = 0; offset <= 7; offset++) {
    const day = addDays(date, offset)
    if (!w.weekdays.includes(isoWeekday(day))) continue
    if (offset === 0 && hm >= w.start) continue
    const start = new Date(zonedInstant(`${day}T${w.start}`, timeZone))
    if (start.getTime() > now.getTime()) return start
  }
  return null
}
