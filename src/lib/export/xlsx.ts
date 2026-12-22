import { Zip, ZipDeflate, strToU8 } from 'fflate'
import type { ColumnCategory, ExportColumn, ExportWriter } from './types'

// An .xlsx is a zip of XML parts. This writes the smallest workbook Excel and LibreOffice
// open: one sheet, inline strings (no shared-strings table to hold in memory) and no
// styles, streamed row by row through fflate's synchronous zip.

// Excel's sheet holds 1,048,576 rows; one is the header.
export const EXCEL_ROW_LIMIT = 1_048_575
const MAX_CELL_LENGTH = 32_767
const MAX_SHEET_NAME = 31

export class ExcelRowLimitError extends Error {
  constructor(limit = EXCEL_ROW_LIMIT) {
    super(`Excel holds at most ${limit.toLocaleString('en-US')} rows; export as CSV`)
    this.name = 'ExcelRowLimitError'
  }
}

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const PACKAGE_RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const DOC_RELS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

function staticParts(sheet: string): Array<[string, string]> {
  return [
    ['[Content_Types].xml', `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
      + '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
      + '</Types>'],
    ['_rels/.rels', `${XML}<Relationships xmlns="${PACKAGE_RELS}">`
      + `<Relationship Id="rId1" Type="${DOC_RELS}/officeDocument" Target="xl/workbook.xml"/>`
      + '</Relationships>'],
    ['xl/workbook.xml', `${XML}<workbook xmlns="${MAIN}" xmlns:r="${DOC_RELS}">`
      + `<sheets><sheet name="${escapeXml(sheet, true)}" sheetId="1" r:id="rId1"/></sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels', `${XML}<Relationships xmlns="${PACKAGE_RELS}">`
      + `<Relationship Id="rId1" Type="${DOC_RELS}/worksheet" Target="worksheets/sheet1.xml"/>`
      + '</Relationships>'],
  ]
}

// Excel refuses []:*?/\ in a sheet name, a leading or trailing ', more than 31 characters,
// and the name History, which it keeps for itself.
export function sheetName(name: string): string {
  let clean = name.replace(/[[\]:*?/\\]/g, '').replace(/^'+|'+$/g, '')
  clean = cut(clean, MAX_SHEET_NAME)
  if (clean.toLowerCase() === 'history') clean = `${clean}_`
  return clean || 'Sheet1'
}

// Cuts to `max` UTF-16 units without leaving half of a surrogate pair.
function cut(text: string, max: number): string {
  if (text.length <= max) return text
  const end = /[\uD800-\uDBFF]/.test(text[max - 1]) ? max - 1 : max
  return text.slice(0, end)
}

// XML 1.0 can't hold most control characters, U+FFFE, U+FFFF or a lone surrogate.
// eslint-disable-next-line no-control-regex -- matching those characters is the point
const INVALID_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

function escapeXml(text: string, attribute = false): string {
  const escaped = text.replace(INVALID_XML, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  return attribute ? escaped.replace(/"/g, '&quot;') : escaped
}

// Excel reads _xHHHH_ in text as an escaped character; _x005F_ keeps the underscore.
const keepEscapes = (text: string) => text.replace(/_x[0-9A-Fa-f]{4}_/g, '_x005F$&')

function columnName(index: number): string {
  let name = ''
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name
  return name
}

// A number cell keeps 15 significant digits; anything longer would be rounded.
function isExactNumber(text: string): boolean {
  if (text.trim() === '' || !Number.isFinite(Number(text))) return false
  const mantissa = text.replace(/^[+-]/, '').split(/[eE]/)[0]
  const digits = mantissa.replace('.', '').replace(/^0+/, '').replace(/0+$/, '')
  return digits.length <= 15
}

const isNumberCategory = (category: ColumnCategory) => category === 'integer' || category === 'float' || category === 'numeric'

// fflate streams each part with its sizes after the data (general-purpose flag bit 3) and
// says so in the local header only. Its last chunk is the central directory and the end
// record: set the same bit there, as the zip format expects; LibreOffice (24.x) refuses a
// file whose local and central headers disagree.
function markDataDescriptors(chunk: Uint8Array): Uint8Array {
  const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  for (let at = 0; view.getUint32(at, true) === 0x02014b50;) {
    chunk[at + 8] |= 8
    at += 46 + view.getUint16(at + 28, true) + view.getUint16(at + 30, true) + view.getUint16(at + 32, true)
  }
  return chunk
}

export function createXlsxWriter(
  columns: ExportColumn[],
  sheet: string,
  rowLimit = EXCEL_ROW_LIMIT,
): ExportWriter & { readonly cellsCut: number } {
  const out: Uint8Array[] = []
  const zip = new Zip((err, data, final) => {
    if (err) throw err
    out.push(final ? markDataDescriptors(data) : data)
  })
  const sheetFile = new ZipDeflate('xl/worksheets/sheet1.xml', { level: 6 })
  let rows = 0
  let cellsCut = 0

  // Everything the zip emitted since the last call.
  const take = (): Uint8Array => {
    if (out.length === 0) return new Uint8Array(0)
    const chunks = out.splice(0)
    if (chunks.length === 1) return chunks[0]
    const joined = new Uint8Array(chunks.reduce((n, chunk) => n + chunk.length, 0))
    let offset = 0
    for (const chunk of chunks) {
      joined.set(chunk, offset)
      offset += chunk.length
    }
    return joined
  }

  const textCell = (ref: string, text: string) => {
    const kept = cut(text, MAX_CELL_LENGTH)
    if (kept.length < text.length) cellsCut++
    return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${keepEscapes(escapeXml(kept))}</t></is></c>`
  }

  const cell = (category: ColumnCategory, value: unknown, ref: string): string => {
    if (value === null || value === undefined || value === '') return ''
    if (typeof value === 'number') return Number.isFinite(value) ? `<c r="${ref}"><v>${value}</v></c>` : textCell(ref, String(value))
    const text = String(value)
    if (isNumberCategory(category) && isExactNumber(text)) return `<c r="${ref}"><v>${text}</v></c>`
    if (category === 'boolean' && (text === 't' || text === 'true')) return `<c r="${ref}" t="b"><v>1</v></c>`
    if (category === 'boolean' && (text === 'f' || text === 'false')) return `<c r="${ref}" t="b"><v>0</v></c>`
    return textCell(ref, text)
  }

  const writeRow = (number: number, cells: string[]) => {
    sheetFile.push(strToU8(`<row r="${number}">${cells.join('')}</row>`))
  }

  return {
    get cellsCut() {
      return cellsCut
    },
    begin: () => {
      for (const [name, content] of staticParts(sheetName(sheet))) {
        const part = new ZipDeflate(name, { level: 6 })
        zip.add(part)
        part.push(strToU8(content), true)
      }
      zip.add(sheetFile)
      sheetFile.push(strToU8(`${XML}<worksheet xmlns="${MAIN}"><sheetData>`))
      writeRow(1, columns.map((column, i) => textCell(`${columnName(i)}1`, column.name)))
      return take()
    },
    row: (values) => {
      if (rows >= rowLimit) throw new ExcelRowLimitError(rowLimit)
      rows++
      const number = rows + 1
      writeRow(number, columns.map((column, i) => cell(column.category, values[i], `${columnName(i)}${number}`)))
      return take()
    },
    end: () => {
      sheetFile.push(strToU8('</sheetData></worksheet>'), true)
      zip.end()
      return take()
    },
  }
}
