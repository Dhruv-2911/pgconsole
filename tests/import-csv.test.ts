import { describe, it, expect } from 'vitest'
import { readDelimited, detectDelimiter, removeFormulaGuard } from '../server/lib/import/csv'
import { ImportFileError, type ImportRow } from '../server/lib/import/types'
import { createWriter } from '../src/lib/export/formats'
import type { ExportColumn } from '../src/lib/export/types'

async function* chunksOf(input: string | Uint8Array, size = Infinity): AsyncGenerator<Uint8Array> {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input
  for (let at = 0; at < bytes.length; at += Math.min(size, bytes.length)) yield bytes.slice(at, at + size)
}

async function read(input: string | Uint8Array, options: { header?: boolean; delimiter?: string; size?: number } = {}) {
  const source = await readDelimited(chunksOf(input, options.size), { header: options.header ?? true, delimiter: options.delimiter })
  const rows: ImportRow[] = []
  for await (const row of source.rows) rows.push(row)
  return { columns: source.columns, delimiter: source.delimiter, rows: rows.map((r) => ({ row: r.row, values: r.values })) }
}

describe('readDelimited', () => {
  it('reads a header and rows, with each row numbered by its line', async () => {
    expect(await read('a,b\r\n1,x\r\n2,y')).toEqual({
      columns: ['a', 'b'],
      delimiter: ',',
      rows: [{ row: 2, values: ['1', 'x'] }, { row: 3, values: ['2', 'y'] }],
    })
  })

  it('reads an empty field as NULL and "" as empty text', async () => {
    expect((await read('a,b,c\r\n,"",x\r\n"",,')).rows.map((r) => r.values)).toEqual([[null, '', 'x'], ['', null, null]])
  })

  it('reads quotes doubled inside quotes, and delimiters inside quotes', async () => {
    expect((await read('a,b\n"say ""hi"", then",2')).rows[0].values).toEqual(['say "hi", then', '2'])
  })

  it('keeps line breaks inside quotes, and numbers each row by the line it starts on', async () => {
    const { rows } = await read('a,b\r\n"one\r\ntwo",x\r\n"three\nfour\rfive",y\r\n3,z')
    expect(rows).toEqual([
      { row: 2, values: ['one\r\ntwo', 'x'] },
      { row: 4, values: ['three\nfour\rfive', 'y'] },
      { row: 7, values: ['3', 'z'] },
    ])
  })

  it.each([['\n'], ['\r'], ['\r\n']])('separates rows with %j', async (newline) => {
    expect(await read(['a,b', '1,2', '3,4'].join(newline))).toMatchObject({ columns: ['a', 'b'], rows: [{ row: 2, values: ['1', '2'] }, { row: 3, values: ['3', '4'] }] })
  })

  it('skips a byte-order mark', async () => {
    expect((await read('\uFEFFid,name\n1,x')).columns).toEqual(['id', 'name'])
  })

  it('refuses a file that is not UTF-8', async () => {
    const latin1 = new Uint8Array([...new TextEncoder().encode('a,b\n'), 0x47, 0x72, 0xfc, 0x2c, 0x31, 0x0a])
    await expect(read(latin1)).rejects.toThrow(new ImportFileError("This file isn't UTF-8 text. In Excel, save it as CSV UTF-8."))
  })

  it('names columns column_1, column_2 … without a header, and reads the first line as a row', async () => {
    expect(await read('1,x\n2,y', { header: false })).toMatchObject({
      columns: ['column_1', 'column_2'],
      rows: [{ row: 1, values: ['1', 'x'] }, { row: 2, values: ['2', 'y'] }],
    })
  })

  it('refuses a row with more or fewer fields than the header', async () => {
    await expect(read('a,b\n1,2\n1,2,3')).rejects.toThrow(new ImportFileError('Row 3 has 3 fields; the header has 2', 3))
    await expect(read('a,b,c\n1,2')).rejects.toThrow('Row 2 has 2 fields; the header has 3')
    await expect(read('1,2\n1', { header: false })).rejects.toThrow('Row 2 has 1 field; the first row has 2')
  })

  it('ignores blank lines at the end, but not in the middle', async () => {
    expect((await read('a,b\n1,2\n\n\r\n')).rows).toHaveLength(1)
    await expect(read('a,b\n1,2\n\n3,4')).rejects.toThrow('Row 3 has 1 field; the header has 2')
  })

  it('reads a single column, where an empty line is NULL', async () => {
    expect((await read('a\nx\n\ny')).rows.map((r) => r.values)).toEqual([['x'], [null], ['y']])
  })

  it('reads a header with no rows, and refuses an empty file', async () => {
    expect(await read('a,b\r\n')).toMatchObject({ columns: ['a', 'b'], rows: [] })
    await expect(read('')).rejects.toThrow(new ImportFileError('The file is empty'))
  })

  it('uses the delimiter it is given', async () => {
    expect((await read('a;b\n"1;2";3', { delimiter: ';' })).rows[0].values).toEqual(['1;2', '3'])
    expect((await read('a\tb\n1\t2', { delimiter: '\t' })).rows[0].values).toEqual(['1', '2'])
  })

  it('reads the same one byte at a time as whole', async () => {
    const text = 'name,"note"\r\n"Grüße 👋","line\r\nbreak, ""quoted"""\r\nplain,\r\n"",é'
    const whole = await read(text)
    expect(await read(text, { size: 1 })).toEqual(whole)
    expect(whole.rows.map((r) => r.values)).toEqual([['Grüße 👋', 'line\r\nbreak, "quoted"'], ['plain', null], ['', 'é']])
  })
})

describe('detectDelimiter', () => {
  it.each([
    ['a,b,c\n1,2,3', ','],
    ['a;b;c\n1;2;3', ';'],
    ['a\tb\tc\n1\t2\t3', '\t'],
    ['a|b|c\n1|2|3', '|'],
    ['"x;y",b\n"1;2",3', ','],
    ['"a,b";c\n"1,2";3\n"3,4";5', ';'],
    ['single\nvalue', ','],
  ])('finds the delimiter of %j', (sample, delimiter) => {
    expect(detectDelimiter(sample)).toBe(delimiter)
  })

  it('is used when no delimiter is given', async () => {
    expect(await read('a;b\n1;2')).toMatchObject({ delimiter: ';', rows: [{ values: ['1', '2'] }] })
  })
})

describe('removeFormulaGuard', () => {
  it.each([
    ["'=SUM(1)", '=SUM(1)'],
    ["'+91 98765 43210", '+91 98765 43210'],
    ["'-5", '-5'],
    ["'@user", '@user'],
    ["' =x", ' =x'],
    ["'\tx", '\tx'],
    ["'hello", "'hello"],
    ["''=x", "''=x"],
    ['=x', '=x'],
    ["'", "'"],
  ])('turns %j into %j', (value, expected) => {
    expect(removeFormulaGuard(value)).toBe(expected)
  })

  it('applies to values and header names', async () => {
    expect(await read("'=name,b\n'-5,'+1")).toMatchObject({ columns: ['=name', 'b'], rows: [{ values: ['-5', '+1'] }] })
  })
})

describe('files the export writers make', () => {
  const columns: ExportColumn[] = [
    { name: 'id', category: 'integer' },
    { name: '=label', category: 'text' },
    { name: 'amount', category: 'numeric' },
    { name: 'doc', category: 'json' },
  ]
  const rows: (string | null)[][] = [
    ['1', 'plain', '123456789012345678901234567890', '{"a": 1}'],
    ['2', '', null, null],
    ['3', null, '-0.5', '[1, "two"]'],
    ['4', 'say "hi", then\nleave', '0', '{}'],
    ['5', '=1+2', '1e-7', '"x"'],
    ['6', '+91 98765 43210', '-1', 'null'],
    ['7', '-5', '2', '1'],
    ['8', '@user', '3', '2'],
    ['9', ' =x', '4', '3'],
    ['10', 'Grüße 👋\r\ntwo', '5', '4'],
    ['11', "'already quoted", '6', '5'],
    ['12', 'tab\tinside', '7', '6'],
  ]

  async function written(format: 'csv' | 'tsv'): Promise<Uint8Array> {
    const writer = createWriter(format, columns, undefined, { quoteEmptyText: true })
    const parts = [writer.begin(), ...rows.map((row) => writer.row(row)), writer.end()]
    return Buffer.concat(parts.map((part) => Buffer.from(part)))
  }

  it.each([['csv', ','], ['tsv', '\t']] as const)('reads %s back to the values written', async (format, delimiter) => {
    const result = await read(await written(format), { delimiter })
    expect(result.columns).toEqual(columns.map((c) => c.name))
    expect(result.rows.map((r) => r.values)).toEqual(rows)
  })
})
