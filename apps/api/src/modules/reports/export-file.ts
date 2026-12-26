import { once } from 'node:events'
import { crc32, createDeflateRaw } from 'node:zlib'

// Zápis exportu reportu do CSV a XLSX (ADR-193). Vlastní minimální zápis místo knihovny: export jen zapisuje jeden list
// s typovanými buňkami, takže stačí šest souborů XML v archivu ZIP z node:zlib, bez závislosti, kterou by bylo potřeba
// sledovat ve skenu zranitelností (ADR-166). Čtení XLSX ani vzorce se nepodporují záměrně: buňka je vždy hodnota.

export type ExportCell =
  | { t: 'text'; v: string }
  // Číslo jako desetinný řetězec z databáze, aby se nezaokrouhlilo přes double dřív, než se zapíše.
  | { t: 'number'; v: string; fmt: 'integer' | 'decimal' | 'money' }
  // Kalendářní den RRRR-MM-DD, neposouvá se podle pásma (ADR-180).
  | { t: 'date'; v: string }
  // Okamžik ISO 8601.
  | { t: 'datetime'; v: string }
  | { t: 'bool'; v: boolean }
  | null

// Řádky jako iterovatelná posloupnost, aby export nedržel v paměti druhou kopii celého výsledku.
export type ExportTable = { sheetName: string; header: string[]; rows: Iterable<ExportCell[]> }

// ---------- CSV ----------

// Text začínající znakem, kterým tabulkový procesor uvozuje vzorec, dostane apostrof (OWASP CSV injection). Týká se jen
// textu: čísla, data a logické hodnoty zapisuje export sám ve strojovém tvaru, takže záporné číslo zůstane číslem.
const FORMULA = /^[=+\-@\t\r]/

export function csvText(v: string): string {
  return FORMULA.test(v) ? `'${v}` : v
}

const csvField = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)

function csvValue(c: ExportCell): string {
  if (c === null) return ''
  switch (c.t) {
    case 'text':
      return csvText(c.v)
    case 'number':
      return NUMBER.test(c.v) ? c.v : csvText(c.v)
    case 'date':
      return c.v
    case 'datetime':
      return new Date(c.v).toISOString()
    case 'bool':
      return c.v ? 'true' : 'false'
  }
}

// RFC 4180 v UTF-8 se značkou BOM, aby Excel poznal kódování, oddělovač čárka a řádky CRLF. Strojově čitelný tvar:
// desetinná tečka, datum RRRR-MM-DD a okamžik ISO 8601 v UTC.
function* csvLines(table: ExportTable): Generator<string> {
  yield '\ufeff' + table.header.map((h) => csvField(csvText(h))).join(',') + '\r\n'
  for (const r of table.rows) yield r.map((c) => csvField(csvValue(c))).join(',') + '\r\n'
}

export function toCsv(table: ExportTable): Buffer {
  return Buffer.concat([...blocks(csvLines(table))])
}

// Text po blocích kolem 1 MB v UTF-8, místo jednoho dlouhého řetězce a pole všech řádků.
function* blocks(texts: Iterable<string>): Generator<Buffer> {
  let parts: string[] = []
  let size = 0
  for (const t of texts) {
    parts.push(t)
    size += t.length
    if (size >= 1 << 20) {
      yield Buffer.from(parts.join(''), 'utf8')
      parts = []
      size = 0
    }
  }
  if (parts.length) yield Buffer.from(parts.join(''), 'utf8')
}

// ---------- XLSX ----------

// Znaky, které XML 1.0 nepřipouští, a osamocené náhradní páry UTF-16.
const INVALID_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g
// Nejdelší text buňky, který Excel otevře.
const MAX_CELL_TEXT = 32_767

const xml = (v: string) => v.replace(INVALID_XML, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

// Název listu nejvýš 31 znaků bez znaků, které Excel v názvu listu nepřipouští.
export function sheetName(name: string): string {
  const clean = name.replace(/[[\]:*?/\\]/g, ' ').replace(INVALID_XML, '').trim().slice(0, 31).trim()
  return clean || 'Report'
}

function columnName(i: number): string {
  let n = i + 1
  let s = ''
  while (n > 0) {
    const m = (n - 1) % 26
    s = String.fromCharCode(65 + m) + s
    n = Math.floor((n - 1) / 26)
  }
  return s
}

const NUMBER = /^-?\d{1,20}(\.\d{1,10})?$/
const EPOCH = Date.UTC(1899, 11, 30)
const serialOfDay = (day: string) => (Date.parse(`${day}T00:00:00Z`) - EPOCH) / 86_400_000

// Formátovač pásma pro převod okamžiku. Vytvoření Intl.DateTimeFormat je drahé, proto jeden na pásmo.
const zoned = new Map<string, Intl.DateTimeFormat>()
function zonedFormat(timeZone: string): Intl.DateTimeFormat {
  let f = zoned.get(timeZone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    zoned.set(timeZone, f)
  }
  return f
}

// Posun pásma vůči UTC. Pásma mění posun nejvýš na čtvrthodinách, proto stačí jeden výpočet přes Intl na čtvrthodinu
// a pásmo, export s desítkami tisíc okamžiků tak volá Intl jen pro několik set různých čtvrthodin.
const offsets = new Map<string, number>()
function offsetMs(ms: number, timeZone: string): number {
  const slot = Math.floor(ms / 900_000)
  const key = `${timeZone}|${slot}`
  let off = offsets.get(key)
  if (off === undefined) {
    const at = slot * 900_000
    const parts = Object.fromEntries(zonedFormat(timeZone).formatToParts(new Date(at)).map((p) => [p.type, p.value]))
    off = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second)) - at
    if (offsets.size > 100_000) offsets.clear()
    offsets.set(key, off)
  }
  return off
}

// Okamžik jako místní čas v pásmu uživatele, protože buňka XLSX pásmo nenese (ADR-180).
function serialOfInstant(instant: string, timeZone: string): number {
  const ms = Date.parse(instant)
  return (ms + offsetMs(ms, timeZone) - EPOCH) / 86_400_000
}

// Formát data a okamžiku podle jazyka uživatele odvozený z Intl, takže platí pro každý jazyk bez seznamu vzorů v kódu.
// Části se rozliší na datu, kde den, měsíc a hodina mají jednu číslici, aby šlo poznat dvoumístný zápis.
export function excelDateFormat(locale: string, withTime: boolean): string {
  const sample = new Date(Date.UTC(2026, 0, 5, 5, 7))
  const opts: Intl.DateTimeFormatOptions = { timeZone: 'UTC', year: 'numeric', month: 'numeric', day: 'numeric', ...(withTime ? { hour: 'numeric', minute: '2-digit' } : {}) }
  return new Intl.DateTimeFormat(locale, opts)
    .formatToParts(sample)
    .map((p) => {
      switch (p.type) {
        case 'day':
          return p.value.length > 1 ? 'dd' : 'd'
        case 'month':
          return p.value.length > 1 ? 'mm' : 'm'
        case 'year':
          return 'yyyy'
        case 'hour':
          return p.value.length > 1 ? 'hh' : 'h'
        case 'minute':
          return 'mm'
        case 'dayPeriod':
          return 'AM/PM'
        default:
          return p.value ? `"${p.value.replace(/"/g, '')}"` : ''
      }
    })
    .join('')
}

// Styly buněk: 0 výchozí, 1 celé číslo, 2 desetinné číslo, 3 částka, 4 datum, 5 okamžik, 6 záhlaví.
const STYLE = { integer: 1, decimal: 2, money: 3, date: 4, datetime: 5, header: 6 } as const

function stylesXml(locale: string): string {
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<numFmts count="2"><numFmt numFmtId="164" formatCode="${xml(excelDateFormat(locale, false))}"/><numFmt numFmtId="165" formatCode="${xml(excelDateFormat(locale, true))}"/></numFmts>` +
    '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>' +
    '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="7">' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    '<xf numFmtId="3" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    '<xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
    '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
    '<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
    '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
    '</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>'
  )
}

function textCell(ref: string, v: string, style = 0): string {
  return `<c r="${ref}" t="inlineStr"${style ? ` s="${style}"` : ''}><is><t xml:space="preserve">${xml(v.slice(0, MAX_CELL_TEXT))}</t></is></c>`
}

function cellXml(ref: string, c: ExportCell, timeZone: string): string {
  if (c === null) return ''
  switch (c.t) {
    case 'text':
      return textCell(ref, c.v)
    case 'number':
      return NUMBER.test(c.v) ? `<c r="${ref}" s="${STYLE[c.fmt]}"><v>${c.v}</v></c>` : textCell(ref, c.v)
    case 'date':
      return `<c r="${ref}" s="${STYLE.date}"><v>${serialOfDay(c.v)}</v></c>`
    case 'datetime':
      return `<c r="${ref}" s="${STYLE.datetime}"><v>${serialOfInstant(c.v, timeZone)}</v></c>`
    case 'bool':
      return `<c r="${ref}" t="b"><v>${c.v ? 1 : 0}</v></c>`
  }
}

function* sheetXml(table: ExportTable, timeZone: string): Generator<string> {
  const widths = table.header.map((h) => Math.min(60, Math.max(10, h.length + 2)))
  yield ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">')
  // Záhlaví zůstává při posunu nahoře.
  yield ('<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>')
  yield (`<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>`)
  yield ('<sheetData>')
  yield (`<row r="1">${table.header.map((h, i) => textCell(`${columnName(i)}1`, h, STYLE.header)).join('')}</row>`)
  const columns = table.header.map((_, i) => columnName(i))
  let r = 1
  for (const row of table.rows) {
    r++
    yield (`<row r="${r}">${row.map((c, ci) => cellXml(`${columns[ci] ?? columnName(ci)}${r}`, c, timeZone)).join('')}</row>`)
  }
  yield ('</sheetData></worksheet>')
}

const CONTENT_TYPES =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
  '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
  '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>'
const ROOT_RELS =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'
const WORKBOOK_RELS =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
  '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'

const workbookXml = (name: string) =>
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
  `<sheets><sheet name="${xml(sheetName(name))}" sheetId="1" r:id="rId1"/></sheets></workbook>`

// Sešit s jedním listem. locale určuje formát data a okamžiku, timeZone převod okamžiku na místní čas uživatele.
export function toXlsx(table: ExportTable, opts: { locale: string; timeZone: string }): Promise<Buffer> {
  return zip([
    { name: '[Content_Types].xml', data: CONTENT_TYPES },
    { name: '_rels/.rels', data: ROOT_RELS },
    { name: 'xl/workbook.xml', data: workbookXml(table.sheetName) },
    { name: 'xl/_rels/workbook.xml.rels', data: WORKBOOK_RELS },
    { name: 'xl/styles.xml', data: stylesXml(opts.locale) },
    { name: 'xl/worksheets/sheet1.xml', data: () => sheetXml(table, opts.timeZone) },
  ])
}

// ---------- ZIP ----------

// Archiv ZIP s kompresí deflate podle APPNOTE 6.3. Pevné datum 1. 1. 1980, aby stejný obsah dal stejné bajty.
const DOS_TIME = 0
const DOS_DATE = (0 << 9) | (1 << 5) | 1

// Obsah souboru je text, nebo posloupnost textů, která se komprimuje průběžně s ohledem na zpětný tlak proudu, takže
// nekomprimovaný list nikdy neleží v paměti celý. Komprese běží v poolu vláken libuv a neblokuje smyčku událostí podu.
type ZipData = string | (() => Iterable<string>)

async function compress(data: ZipData): Promise<{ packed: Buffer; crc: number; size: number }> {
  const deflater = createDeflateRaw()
  const packed: Buffer[] = []
  deflater.on('data', (b: Buffer) => packed.push(b))
  const finished = once(deflater, 'end')
  let crc = 0
  let size = 0
  for (const b of blocks(typeof data === 'string' ? [data] : data())) {
    crc = crc32(b, crc)
    size += b.length
    if (!deflater.write(b)) await once(deflater, 'drain')
  }
  deflater.end()
  await finished
  return { packed: Buffer.concat(packed), crc, size }
}

export async function zip(files: { name: string; data: ZipData }[]): Promise<Buffer> {
  const parts: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const f of files) {
    const { packed, crc, size } = await compress(f.data)
    const name = Buffer.from(f.name, 'utf8')
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(8, 8)
    local.writeUInt16LE(DOS_TIME, 10)
    local.writeUInt16LE(DOS_DATE, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(packed.length, 18)
    local.writeUInt32LE(size, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    const header = Buffer.alloc(46)
    header.writeUInt32LE(0x02014b50, 0)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(20, 6)
    header.writeUInt16LE(0x0800, 8)
    header.writeUInt16LE(8, 10)
    header.writeUInt16LE(DOS_TIME, 12)
    header.writeUInt16LE(DOS_DATE, 14)
    header.writeUInt32LE(crc, 16)
    header.writeUInt32LE(packed.length, 20)
    header.writeUInt32LE(size, 24)
    header.writeUInt16LE(name.length, 28)
    header.writeUInt32LE(offset, 42)
    parts.push(local, name, packed)
    central.push(header, name)
    offset += local.length + name.length + packed.length
  }
  const dir = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(dir.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, dir, end])
}
