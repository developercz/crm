import { describe, expect, it } from 'vitest'
import { CsvError, csvRecords, parseCsv } from '../src/modules/import/adapters/csv.js'

// CSV výsledků Bulk API 2.0 (C7): uvozovky, oddělovač a zalomení řádku v hodnotě, LF i CRLF.
describe('CSV výsledků Bulk API 2.0', () => {
  it('hodnoty v uvozovkách s čárkou, zdvojenou uvozovkou a zalomením řádku', () => {
    const text = '"Id","Name","Description"\n"001","Alfa, s.r.o.","Řádek 1\nŘádek 2 ""citace"""\n"002","Beta",""\n'
    expect(parseCsv(text)).toEqual([
      ['Id', 'Name', 'Description'],
      ['001', 'Alfa, s.r.o.', 'Řádek 1\nŘádek 2 "citace"'],
      ['002', 'Beta', ''],
    ])
  })

  it('CRLF, BOM, hodnoty bez uvozovek a poslední řádek bez zalomení', () => {
    expect(parseCsv('\ufeffa,b\r\n1,"x\r\ny"\r\n2,3')).toEqual([
      ['a', 'b'],
      ['1', 'x\r\ny'],
      ['2', '3'],
    ])
    expect(parseCsv('')).toEqual([])
    expect(parseCsv('a,b\n')).toEqual([['a', 'b']])
  })

  it('jiný oddělovač', () => {
    expect(parseCsv('a|b\n"1|2"|3\n', '|')).toEqual([
      ['a', 'b'],
      ['1|2', '3'],
    ])
  })

  it('poškozené CSV vyhodí CsvError', () => {
    expect(() => parseCsv('"a,b\n1,2')).toThrow(CsvError)
    expect(() => parseCsv('"a"x,b\n')).toThrow(CsvError)
    expect(() => parseCsv('a"b,c\n')).toThrow(CsvError)
    expect(() => parseCsv('a\rb\n')).toThrow(CsvError)
    expect(() => csvRecords('a,b\n1\n')).toThrow(CsvError)
  })

  it('záznamy podle hlavičky, prázdná hodnota je null', () => {
    expect(csvRecords('"Id","Email"\n"003",""\n"004","eva@example.cz"\n')).toEqual({
      header: ['Id', 'Email'],
      records: [
        { Id: '003', Email: null },
        { Id: '004', Email: 'eva@example.cz' },
      ],
    })
    expect(csvRecords('')).toEqual({ header: [], records: [] })
  })
})
