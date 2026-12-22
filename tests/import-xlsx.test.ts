import os from 'os'
import path from 'path'
import { mkdtemp, rm, writeFile } from 'fs/promises'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { strToU8, zipSync } from 'fflate'
import { readXlsx } from '../server/lib/import/xlsx'
import { ImportFileError, type ImportRow } from '../server/lib/import/types'
import { createWriter } from '../src/lib/export/formats'
import type { ExportColumn } from '../src/lib/export/types'

const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships'
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
const NOT_XLSX = "This file isn't an Excel workbook (.xlsx)"

// Built the way Excel writes a workbook: date and number formats in styles.xml, every
// text in sharedStrings.xml (rich text and phonetic runs too), formulas with their results.
const STYLES = `${XML}<styleSheet xmlns="${MAIN}">
<numFmts count="3"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd\\ hh:mm"/><numFmt numFmtId="165" formatCode="[$-409]d\\-mmm\\-yy;@"/><numFmt numFmtId="166" formatCode="&quot;Day &quot;0"/></numFmts>
<cellXfs count="7"><xf numFmtId="0"/><xf numFmtId="14" applyNumberFormat="1"/><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="166"/><xf numFmtId="2"/><xf numFmtId="21"/></cellXfs>
</styleSheet>`
const SHARED = `${XML}<sst xmlns="${MAIN}" count="8" uniqueCount="8">
<si><t>id</t></si><si><t>name</t></si><si><t>when</t></si><si><t>Grüße 👋</t></si>
<si><r><t xml:space="preserve">bold </t></r><r><rPr><b/></rPr><t>part</t></r><rPh sb="0" eb="1"><t>ignored</t></rPh></si>
<si><t>line_x000D_
break</t></si><si><t>amount</t></si><si><t>flag</t></si>
</sst>`
const HEADER = '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>6</v></c><c r="E1" t="s"><v>7</v></c></row>'
const SHEET1 = `${HEADER}
<row r="2"><c r="A2"><v>1</v></c><c r="B2" t="s"><v>3</v></c><c r="C2" s="1"><v>46378</v></c><c r="D2" s="5"><v>1234.5</v></c><c r="E2" t="b"><v>1</v></c></row>
<row r="3"><c r="A3"><v>2</v></c><c r="B3" t="s"><v>4</v></c><c r="C3" s="2"><v>46378.5</v></c><c r="D3"><f>1+1</f><v>2</v></c><c r="E3" t="b"><v>0</v></c></row>
<row r="4"><c r="A4" s="5"/><c r="B4" s="5"/></row>
<row r="6"><c r="A6"><v>3</v></c><c r="B6" t="inlineStr"><is><t>inline</t></is></c></row>
<row r="7"><c r="A7"><v>4</v></c><c r="B7" t="str"><f>B6&amp;"!"</f><v>from formula</v></c><c r="C7" s="3"><v>46378</v></c><c r="D7" s="4"><v>5</v></c><c r="E7" s="6"><v>0.75</v></c></row>
<row r="8"><c r="A8"><v>5</v></c><c r="B8" t="s"><v>5</v></c><c r="D8"><v>1.0000000000000001E-3</v></c></row>`

const EXPECTED: ImportRow[] = [
  { row: 2, values: ['1', 'Grüße 👋', '2026-12-22', '1234.5', 'true'] },
  { row: 3, values: ['2', 'bold part', '2026-12-22 12:00:00', '2', 'false'] },
  { row: 6, values: ['3', 'inline', null, null, null] },
  { row: 7, values: ['4', 'from formula', '2026-12-22', '5', '18:00:00'] },
  { row: 8, values: ['5', 'line\r\nbreak', null, '1.0000000000000001E-3', null] },
]

function workbook(sheet1: string, options: { date1904?: boolean; sheet2?: string; sheetFirst?: boolean; stored?: boolean; parts?: Record<string, string | null> } = {}): Uint8Array {
  const parts: Record<string, string | null> = {
    '[Content_Types].xml': `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>`,
    '_rels/.rels': `${XML}<Relationships xmlns="${PKG}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `${XML}<workbook xmlns="${MAIN}" xmlns:r="${REL}"><workbookPr${options.date1904 ? ' date1904="1"' : ''}/><sheets><sheet name="Data" sheetId="1" r:id="rId1"/><sheet name="Other" sheetId="2" r:id="rId2"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `${XML}<Relationships xmlns="${PKG}"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL}/worksheet" Target="/xl/worksheets/sheet2.xml"/><Relationship Id="rId3" Type="${REL}/styles" Target="styles.xml"/><Relationship Id="rId4" Type="${REL}/sharedStrings" Target="sharedStrings.xml"/></Relationships>`,
    'xl/styles.xml': STYLES,
    'xl/sharedStrings.xml': SHARED,
    'xl/worksheets/sheet1.xml': `${XML}<worksheet xmlns="${MAIN}"><sheetData>${sheet1}</sheetData></worksheet>`,
    'xl/worksheets/sheet2.xml': `${XML}<worksheet xmlns="${MAIN}"><sheetData>${options.sheet2 ?? ''}</sheetData></worksheet>`,
    ...options.parts,
  }
  let names = Object.keys(parts).filter((name) => parts[name] !== null)
  if (options.sheetFirst) names = ['xl/worksheets/sheet1.xml', ...names.filter((n) => n !== 'xl/worksheets/sheet1.xml').reverse()]
  return zipSync(Object.fromEntries(names.map((name) => [name, [strToU8(parts[name]!), { level: options.stored ? 0 : 6 }]])))
}

let dir: string
let count = 0
beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'pgc-import-xlsx-'))
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function read(bytes: Uint8Array, options: { header?: boolean; sheet?: string } = {}) {
  const file = path.join(dir, `book-${++count}.xlsx`)
  await writeFile(file, bytes)
  const source = await readXlsx(file, { header: options.header ?? true, sheet: options.sheet })
  const rows: ImportRow[] = []
  for await (const row of source.rows) rows.push(row)
  return { columns: source.columns, sheets: source.sheets, rows }
}

describe('readXlsx', () => {
  it('reads a workbook built as Excel writes one', async () => {
    expect(await read(workbook(SHEET1))).toEqual({
      columns: ['id', 'name', 'when', 'amount', 'flag'],
      sheets: ['Data', 'Other'],
      rows: EXPECTED,
    })
  })

  it('reads the parts in the order it needs, stored or deflated', async () => {
    expect((await read(workbook(SHEET1, { sheetFirst: true, stored: true }))).rows).toEqual(EXPECTED)
  })

  it('reads many shared strings, multi-byte ones too, on both sides of each batch', async () => {
    const strings = Array.from({ length: 25_001 }, (_, i) => (i % 3 === 0 ? `Grüße ${i} 👋` : `s${i}`))
    const shared = `${XML}<sst xmlns="${MAIN}">${strings.map((text) => `<si><t>${text}</t></si>`).join('')}</sst>`
    const picks = [0, 1, 9_999, 10_000, 10_001, 19_999, 20_000, 25_000]
    const sheet = picks.map((index, i) => `<row r="${i + 1}"><c r="A${i + 1}" t="s"><v>${index}</v></c></row>`).join('')
    const { rows } = await read(workbook(sheet, { parts: { 'xl/sharedStrings.xml': shared } }), { header: false })
    expect(rows.map((r) => r.values[0])).toEqual(picks.map((index) => strings[index]))
  })

  it('reads the sheet it is given, without a header', async () => {
    const sheet2 = '<row r="1"><c r="A1" t="inlineStr"><is><t>x</t></is></c><c r="B1"><v>10</v></c></row><row r="2"><c r="B2"><v>11</v></c></row>'
    expect(await read(workbook(SHEET1, { sheet2 }), { sheet: 'Other', header: false })).toMatchObject({
      columns: ['column_1', 'column_2'],
      rows: [{ row: 1, values: ['x', '10'] }, { row: 2, values: [null, '11'] }],
    })
    await expect(read(workbook(SHEET1), { sheet: 'Nope' })).rejects.toThrow(new ImportFileError('There is no sheet "Nope" in this workbook'))
  })

  it('reads dates in the 1900 system, around its leap-year quirk', async () => {
    const sheet = `<row r="1"><c r="A1" t="s"><v>2</v></c></row>${[1, 59, 61, 46378].map((serial, i) => `<row r="${i + 2}"><c r="A${i + 2}" s="1"><v>${serial}</v></c></row>`).join('')}`
    expect((await read(workbook(sheet))).rows.map((r) => r.values[0])).toEqual(['1900-01-01', '1900-02-28', '1900-03-01', '2026-12-22'])
  })

  it('reads dates in the 1904 system', async () => {
    const sheet = '<row r="1"><c r="A1" t="s"><v>2</v></c></row><row r="2"><c r="A2" s="1"><v>0</v></c></row><row r="3"><c r="A3" s="2"><v>1462.25</v></c></row>'
    expect((await read(workbook(sheet, { date1904: true }))).rows.map((r) => r.values[0])).toEqual(['1904-01-01', '1908-01-02 06:00:00'])
  })

  it('stops at an error cell, naming its row and column', async () => {
    const sheet = `${HEADER}<row r="7"><c r="A7"><v>1</v></c><c r="C7" t="e"><f>NA()</f><v>#N/A</v></c></row>`
    await expect(read(workbook(sheet))).rejects.toThrow(new ImportFileError('Row 7, column C holds an Excel error (#N/A)', 7, 'C'))
  })

  it('stops at a value after the header\'s last column', async () => {
    const sheet = `${HEADER}<row r="3"><c r="A3"><v>1</v></c><c r="F3"><v>2</v></c></row>`
    await expect(read(workbook(sheet))).rejects.toThrow("Row 3 has a value in column F, after the header's last column (E)")
  })

  it('refuses a file that is not a workbook', async () => {
    await expect(read(strToU8('id,name\n1,x'))).rejects.toThrow(new ImportFileError(NOT_XLSX))
    await expect(read(zipSync({ 'readme.txt': strToU8('hello') }))).rejects.toThrow(NOT_XLSX)
    await expect(read(workbook(SHEET1, { parts: { 'xl/worksheets/sheet1.xml': null } }))).rejects.toThrow(NOT_XLSX)
  })
})

describe('files the Excel writer makes', () => {
  const columns: ExportColumn[] = [
    { name: 'id', category: 'integer' },
    { name: 'label', category: 'text' },
    { name: 'amount', category: 'numeric' },
    { name: 'ok', category: 'boolean' },
    { name: 'note', category: 'text' },
  ]
  const rows: (string | null)[][] = [
    ['1', 'plain', '123456789012345678901234567890', 't', null],
    ['2', '', '-0.5', 'f', 'x'],
    ['3', '=1+2', '0.1', null, 'Grüße 👋\nline'],
  ]

  it('read back to the values written; empty text comes back NULL', async () => {
    const writer = createWriter('xlsx', columns, { schema: 'public', table: 'exp' })
    const bytes = Buffer.concat([writer.begin(), ...rows.map((row) => writer.row(row)), writer.end()].map((part) => Buffer.from(part)))
    const result = await read(bytes)
    expect(result.columns).toEqual(columns.map((c) => c.name))
    expect(result.sheets).toEqual(['exp'])
    expect(result.rows.map((r) => r.values)).toEqual([
      ['1', 'plain', '123456789012345678901234567890', 'true', null],
      ['2', null, '-0.5', 'false', 'x'],
      ['3', '=1+2', '0.1', null, 'Grüße 👋\nline'],
    ])
  })
})
