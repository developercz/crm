import type { FxConfig } from '../../platform/config.js'
import { OutboundDeferred, type OutboundCall, type OutboundGateway } from '../../platform/outbound.js'
import { ProblemError } from '../../platform/problem.js'

// Kurzovní lístek ČNB (ADR-177). Textový výstup denni_kurz.txt?date=DD.MM.RRRR vrací lístek platný k požadovanému dni:
// první řádek je datum vyhlášení a pořadové číslo (18.12.2026 #243), druhý záhlaví země|měna|množství|kód|kurz, dál
// řádek na měnu s desetinnou čárkou. Pro den bez vyhlášení (víkend, svátek, den před 14:30) vrací poslední vyhlášený
// lístek s jeho datem. rok.txt?rok=RRRR má záhlaví Datum|1 AUD|100 HUF|... a řádek na den vyhlášení, záhlaví se opakuje
// před dnem, kdy se změnil seznam měn. Kurz platí za množství jednotek měny (například 100 JPY).

export type CnbRate = { currency: string; amount: number; rate: string }
export type CnbList = { date: string; number: number | null; rates: CnbRate[] }

// Chyba zdroje bez textu odpovědi (ADR-142).
export class CnbError extends Error {
  constructor(readonly code: 'unavailable' | 'timeout' | 'http_status' | 'invalid_response') {
    super(`ČNB: ${code}`)
  }
}

const DATE = /^(\d{2})\.(\d{2})\.(\d{4})/
const RATE = /^\d+(,\d{1,4})?$/

function isoDate(text: string): string | null {
  const m = DATE.exec(text.trim())
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null
}

// Kurz s desetinnou tečkou, jak ho ukládá databáze.
const rateOf = (v: string) => v.trim().replace(',', '.')

export function parseDaily(text: string): CnbList {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const date = isoDate(lines[0] ?? '')
  if (!date) throw new CnbError('invalid_response')
  const number = /#(\d+)/.exec(lines[0]!)
  const rates: CnbRate[] = []
  for (const line of lines.slice(1)) {
    const f = line.split('|')
    if (f.length !== 5 || !/^[A-Z]{3}$/.test(f[3]!) || !/^\d+$/.test(f[2]!) || !RATE.test(f[4]!)) continue
    rates.push({ currency: f[3]!, amount: Number(f[2]), rate: rateOf(f[4]!) })
  }
  if (!rates.length) throw new CnbError('invalid_response')
  return { date, number: number ? Number(number[1]) : null, rates }
}

export function parseYear(text: string): CnbList[] {
  const lists: CnbList[] = []
  let columns: { currency: string; amount: number }[] | null = null
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const f = line.split('|')
    if (f[0] === 'Datum') {
      columns = f.slice(1).map((c) => {
        const m = /^(\d+) ([A-Z]{3})$/.exec(c.trim())
        if (!m) throw new CnbError('invalid_response')
        return { currency: m[2]!, amount: Number(m[1]) }
      })
      continue
    }
    const date = isoDate(f[0]!)
    if (!date || !columns) throw new CnbError('invalid_response')
    const rates: CnbRate[] = []
    f.slice(1).forEach((v, i) => {
      const col = columns![i]
      if (col && RATE.test(v.trim())) rates.push({ ...col, rate: rateOf(v) })
    })
    if (rates.length) lists.push({ date, number: null, rates })
  }
  return lists.sort((a, b) => (a.date < b.date ? -1 : 1))
}

const cnbDate = (date: string) => date.split('-').reverse().join('.')

export type CnbClient = {
  daily(date: string, call: OutboundCall): Promise<CnbList>
  year(year: number, call: OutboundCall): Promise<CnbList[]>
}

// Klient volá ČNB jen přes bránu odchozích volání (ADR-163). Chyby sítě převede na CnbError, limit brány (503
// upstream-throttled), odložení hromadného volání a přerušení při ukončení podu nechá projít beze změny.
export function cnbClient(config: FxConfig, outbound: OutboundGateway): CnbClient {
  async function get(path: string, call: OutboundCall): Promise<string> {
    let res: Response
    try {
      res = await outbound.fetch({ system: 'cnb', scope: 'cnb', url: new URL(path, config.cnbBaseUrl), timeoutMs: config.requestTimeoutMs, init: { headers: { accept: 'text/plain' } }, ...call })
    } catch (e) {
      if (e instanceof ProblemError || e instanceof OutboundDeferred || call.signal.aborted) throw e
      throw new CnbError((e as { name?: string }).name === 'TimeoutError' ? 'timeout' : 'unavailable')
    }
    if (!res.ok) {
      await res.body?.cancel()
      throw new CnbError('http_status')
    }
    return res.text()
  }
  return {
    daily: async (date, call) => parseDaily(await get(`denni_kurz.txt?date=${cnbDate(date)}`, call)),
    year: async (year, call) => parseYear(await get(`rok.txt?rok=${year}`, call)),
  }
}
