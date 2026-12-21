// Čtení CSV podle RFC 4180 pro výsledky Bulk API 2.0 Salesforce (C7). Hodnota v uvozovkách smí obsahovat oddělovač,
// zalomení řádku a zdvojené uvozovky. Řádky smí končit LF i CRLF. Vlastní parser bez závislosti, protože formát je malý
// a pevný a každá další knihovna je riziko dodavatelského řetězce (threat model T32).
// Výsledky se čtou po částech s omezeným počtem záznamů (maxRecords), takže jedna část se parsuje celá v paměti.

export class CsvError extends Error {}

export function parseCsv(text: string, delimiter = ','): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  // Pole začalo uvozovkou, po její uzavírací dvojici smí následovat jen oddělovač nebo konec řádku.
  let afterQuote = false
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0
  const endField = () => {
    row.push(field)
    field = ''
    afterQuote = false
  }
  const endRow = () => {
    endField()
    rows.push(row)
    row = []
  }
  for (; i < text.length; i++) {
    const c = text[i]!
    if (quoted) {
      if (c !== '"') field += c
      else if (text[i + 1] === '"') {
        field += '"'
        i++
      } else {
        quoted = false
        afterQuote = true
      }
      continue
    }
    if (c === delimiter) endField()
    else if (c === '\n') endRow()
    else if (c === '\r') {
      if (text[i + 1] !== '\n') throw new CsvError('osamocený znak CR')
    } else if (afterQuote) throw new CsvError('znak za uzavírací uvozovkou')
    else if (c === '"') {
      if (field !== '') throw new CsvError('uvozovka uprostřed pole')
      quoted = true
    } else field += c
  }
  if (quoted) throw new CsvError('neuzavřená uvozovka')
  // Poslední řádek bez zalomení. Prázdný text nebo text končící zalomením další řádek nemá.
  if (field !== '' || row.length || afterQuote) endRow()
  return rows
}

// Řádky jako záznamy podle hlavičky. Prázdná hodnota je null, Bulk API 2.0 rozdíl mezi prázdným řetězcem a null nedělá.
export function csvRecords(text: string, delimiter = ','): { header: string[]; records: Record<string, string | null>[] } {
  const rows = parseCsv(text, delimiter)
  if (!rows.length) return { header: [], records: [] }
  const header = rows[0]!
  const records = rows.slice(1).map((r) => {
    if (r.length !== header.length) throw new CsvError('řádek má jiný počet polí než hlavička')
    return Object.fromEntries(header.map((h, i) => [h, r[i] === '' ? null : r[i]!]))
  })
  return { header, records }
}
