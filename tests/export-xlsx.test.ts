import { strFromU8, unzipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { createWriter } from '../src/lib/export/formats'
import type { ExportColumn, ExportWriter } from '../src/lib/export/types'
import { ExcelRowLimitError, sheetName } from '../src/lib/export/xlsx'
import { serializeExportBytes } from '../src/lib/export-csv'

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'

function run(writer: ExportWriter, rows: unknown[][]): Uint8Array {
  const chunks = [writer.begin(), ...rows.map((row) => writer.row(row)), writer.end()]
  const out = new Uint8Array(chunks.reduce((n, chunk) => n + chunk.length, 0))
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

function parts(file: Uint8Array): Record<string, string> {
  return Object.fromEntries(Object.entries(unzipSync(file)).map(([name, data]) => [name, strFromU8(data)]))
}

// The <sheetData> of a one-column sheet, from its rows' values.
function sheetData(columns: ExportColumn[], rows: unknown[][]): string {
  const xml = parts(run(createWriter('xlsx', columns, { schema: 'public', table: 't' }), rows))['xl/worksheets/sheet1.xml']
  return xml.slice(xml.indexOf('<sheetData>') + '<sheetData>'.length, xml.indexOf('</sheetData>'))
}

describe('the .xlsx package', () => {
  it('holds the five parts of a workbook with one sheet', () => {
    const columns: ExportColumn[] = [{ name: 'id', category: 'integer' }, { name: 'name', category: 'text' }]
    const file = parts(run(createWriter('xlsx', columns, { schema: 'public', table: 'orders' }), [['1', 'Asha'], ['2', null]]))
    expect(Object.keys(file)).toEqual([
      '[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/worksheets/sheet1.xml',
    ])
    expect(file['[Content_Types].xml']).toBe(`${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
      + '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
      + '</Types>')
    expect(file['_rels/.rels']).toBe(`${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
      + '</Relationships>')
    expect(file['xl/workbook.xml']).toBe(`${XML}<workbook xmlns="${MAIN}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">`
      + '<sheets><sheet name="orders" sheetId="1" r:id="rId1"/></sheets></workbook>')
    expect(file['xl/_rels/workbook.xml.rels']).toBe(`${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
      + '</Relationships>')
    expect(file['xl/worksheets/sheet1.xml']).toBe(`${XML}<worksheet xmlns="${MAIN}"><sheetData>`
      + '<row r="1"><c r="A1" t="inlineStr"><is><t xml:space="preserve">id</t></is></c><c r="B1" t="inlineStr"><is><t xml:space="preserve">name</t></is></c></row>'
      + '<row r="2"><c r="A2"><v>1</v></c><c r="B2" t="inlineStr"><is><t xml:space="preserve">Asha</t></is></c></row>'
      + '<row r="3"><c r="A3"><v>2</v></c></row>'
      + '</sheetData></worksheet>')
  })

  // LibreOffice (24.x) refuses a zip whose local and central headers disagree, and the
  // streamed parts' sizes come after their data (general-purpose flag bit 3).
  it("gives each part's central directory entry the same flags as its local header", () => {
    const file = run(createWriter('xlsx', [{ name: 'a', category: 'text' }], { schema: 'public', table: 't' }), [['x']])
    const view = new DataView(file.buffer, file.byteOffset, file.byteLength)
    const eocd = file.length - 22
    expect(view.getUint32(eocd, true)).toBe(0x06054b50)
    const count = view.getUint16(eocd + 10, true)
    let at = view.getUint32(eocd + 16, true)
    const flags: Array<[number, number]> = []
    for (let i = 0; i < count; i++) {
      expect(view.getUint32(at, true)).toBe(0x02014b50)
      const local = view.getUint32(at + 42, true)
      flags.push([view.getUint16(at + 8, true), view.getUint16(local + 6, true)])
      at += 46 + view.getUint16(at + 28, true) + view.getUint16(at + 30, true) + view.getUint16(at + 32, true)
    }
    expect(flags).toHaveLength(5)
    for (const [central, local] of flags) {
      expect(local & 8).toBe(8)
      expect(central).toBe(local)
    }
  })

  it('names the sheet "query" for a query export', () => {
    const file = parts(run(createWriter('xlsx', [{ name: 'a', category: 'text' }]), []))
    expect(file['xl/workbook.xml']).toContain('<sheet name="query" sheetId="1" r:id="rId1"/>')
  })
})

describe('cells', () => {
  const cell = (category: ExportColumn['category'], value: unknown) =>
    sheetData([{ name: 'a', category }], [[value]]).replace('<row r="1"><c r="A1" t="inlineStr"><is><t xml:space="preserve">a</t></is></c></row>', '')

  it('writes numbers Excel keeps exact as numbers, and longer ones as text', () => {
    expect(cell('integer', '-5')).toBe('<row r="2"><c r="A2"><v>-5</v></c></row>')
    expect(cell('numeric', '0.10')).toBe('<row r="2"><c r="A2"><v>0.10</v></c></row>')
    expect(cell('float', '-1.5e-07')).toBe('<row r="2"><c r="A2"><v>-1.5e-07</v></c></row>')
    expect(cell('numeric', '123456789012345')).toBe('<row r="2"><c r="A2"><v>123456789012345</v></c></row>')
    expect(cell('integer', '1000000000000000000')).toBe('<row r="2"><c r="A2"><v>1000000000000000000</v></c></row>')
    expect(cell('integer', '9007199254740993')).toBe('<row r="2"><c r="A2" t="inlineStr"><is><t xml:space="preserve">9007199254740993</t></is></c></row>')
    expect(cell('numeric', '123456789012345678901234567890.123')).toContain('t="inlineStr"')
    expect(cell('float', 'NaN')).toContain('<t xml:space="preserve">NaN</t>')
    expect(cell('float', '-Infinity')).toContain('<t xml:space="preserve">-Infinity</t>')
    expect(cell('text', 42)).toBe('<row r="2"><c r="A2"><v>42</v></c></row>')
  })

  it('writes booleans as TRUE and FALSE, and NULL or empty as no cell', () => {
    expect(cell('boolean', 't')).toBe('<row r="2"><c r="A2" t="b"><v>1</v></c></row>')
    expect(cell('boolean', 'f')).toBe('<row r="2"><c r="A2" t="b"><v>0</v></c></row>')
    expect(cell('boolean', null)).toBe('<row r="2"></row>')
    expect(cell('text', '')).toBe('<row r="2"></row>')
    expect(cell('integer', undefined)).toBe('<row r="2"></row>')
  })

  it('escapes XML, removes characters XML cannot hold, and keeps _xHHHH_ as typed', () => {
    expect(cell('text', '<a href="x">&</a>\ttab\nline\u0001\u0008\uFFFE end')).toBe(
      '<row r="2"><c r="A2" t="inlineStr"><is><t xml:space="preserve">&lt;a href="x"&gt;&amp;&lt;/a&gt;\ttab\nline end</t></is></c></row>')
    expect(cell('text', 'a_x0041_b')).toContain('<t xml:space="preserve">a_x005F_x0041_b</t>')
    expect(cell('json', '{"k": [1, 2]}')).toContain('<t xml:space="preserve">{"k": [1, 2]}</t>')
  })

  it('cuts text at 32,767 characters, without splitting an emoji, and counts the cut cells', () => {
    const writer = createWriter('xlsx', [{ name: 'a', category: 'text' }, { name: 'b', category: 'text' }])
    const long = 'x'.repeat(32_766) + '🐘' + 'tail'
    const file = parts(run(writer, [[long, 'y'.repeat(40_000)], ['short', 'z'.repeat(32_767)]]))
    expect(writer.cellsCut).toBe(2)
    const texts = [...file['xl/worksheets/sheet1.xml'].matchAll(/<t xml:space="preserve">([^<]*)<\/t>/g)].map((m) => m[1])
    expect(texts.map((t) => t.length)).toEqual([1, 1, 32_766, 32_767, 5, 32_767])
  })

  it('names columns past Z as AA, AB…', () => {
    const columns: ExportColumn[] = Array.from({ length: 28 }, (_, i) => ({ name: `c${i}`, category: 'integer' }))
    const data = sheetData(columns, [columns.map((_, i) => String(i))])
    expect(data).toContain('<c r="Z2"><v>25</v></c><c r="AA2"><v>26</v></c><c r="AB2"><v>27</v></c>')
  })
})

describe('sheet names', () => {
  it("follows Excel's rules", () => {
    expect(sheetName('a/b[c]:d*e?f\\g')).toBe('abcdefg')
    expect(sheetName('x'.repeat(40))).toBe('x'.repeat(31))
    expect(sheetName('History')).toBe('History_')
    expect(sheetName("'quoted'")).toBe('quoted')
    expect(sheetName('')).toBe('Sheet1')
    expect(sheetName('a&b<c>')).toBe('a&b<c>')
    expect(parts(run(createWriter('xlsx', [], { schema: 's', table: 'a&b<c>"' }), []))['xl/workbook.xml']).toContain('name="a&amp;b&lt;c&gt;&quot;"')
  })
})

describe('the row limit', () => {
  it('stops at the limit with the message', () => {
    const writer = createWriter('xlsx', [{ name: 'a', category: 'integer' }], undefined, { excelRowLimit: 3 })
    writer.begin()
    for (let i = 0; i < 3; i++) writer.row([String(i)])
    expect(() => writer.row(['3'])).toThrow(ExcelRowLimitError)
    expect(() => writer.row(['3'])).toThrow('Excel holds at most 3 rows; export as CSV')
  })

  it('names the real limit by default', () => {
    expect(new ExcelRowLimitError().message).toBe('Excel holds at most 1,048,575 rows; export as CSV')
  })
})

describe("the grid's Excel export", () => {
  it('uses the grid column types for number cells', () => {
    const columns = [{ name: 'id', type: 'int4' }, { name: 'total', type: 'numeric' }, { name: 'name', type: 'text' }]
    const file = parts(serializeExportBytes(columns, [{ id: '1', total: '120.50', name: '-5' }], 'xlsx'))
    expect(file['xl/worksheets/sheet1.xml']).toContain(
      '<row r="2"><c r="A2"><v>1</v></c><c r="B2"><v>120.50</v></c><c r="C2" t="inlineStr"><is><t xml:space="preserve">-5</t></is></c></row>')
    expect(file['xl/workbook.xml']).toContain('<sheet name="query"')
  })
})
