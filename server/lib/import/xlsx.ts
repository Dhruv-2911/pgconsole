import path from 'path'
import { SaxesParser, type SaxesTagNS } from 'saxes'
import { openZip, type ZipFile } from './zip'
import { ImportFileError, numberedColumns, type ImportRow, type ImportSource } from './types'

// Excel workbooks (.xlsx) as Excel, LibreOffice and our own export write them: the small
// parts (relationships, workbook, styles, shared strings) are read first, then the sheet
// streams through saxes row by row. Only the shared strings are held in memory.

const NOT_XLSX = "This file isn't an Excel workbook (.xlsx)"

export interface XlsxSource extends ImportSource {
  sheets: string[]
  close(): Promise<void> // closes the file even when the rows aren't read to the end
}

type DateFormat = 'date' | 'datetime' | 'time'

interface Workbook {
  sheets: { name: string; part: string }[]
  date1904: boolean
  styles: (DateFormat | undefined)[] // by cell style index
  shared: SharedStrings
}

interface SheetRow {
  row: number
  values: (string | null)[] // by column index, sparse
}

export async function readXlsx(filePath: string, options: { header: boolean; sheet?: string }): Promise<XlsxSource> {
  let zip: ZipFile
  try {
    zip = await openZip(filePath)
  } catch {
    throw new ImportFileError(NOT_XLSX)
  }
  try {
    const book = await readWorkbook(zip)
    const sheet = options.sheet === undefined ? book.sheets[0] : book.sheets.find((s) => s.name === options.sheet)
    if (!sheet) throw new ImportFileError(`There is no sheet "${options.sheet}" in this workbook`)
    if (!zip.has(sheet.part)) throw new ImportFileError(NOT_XLSX)

    const stream = sheetRows(zip, sheet.part, book)
    const first = await stream.next()
    if (first.done) throw new ImportFileError(`The sheet "${sheet.name}" is empty`)
    const width = first.value.values.length
    const columns = options.header ? Array.from({ length: width }, (_, i) => first.value.values[i] ?? '') : numberedColumns(width)
    const toRow = (sheetRow: SheetRow): ImportRow => {
      if (sheetRow.values.length > width) {
        const last = options.header ? "the header's last column" : "the first row's last column"
        throw new ImportFileError(
          `Row ${sheetRow.row} has a value in column ${columnLetters(sheetRow.values.length - 1)}, after ${last} (${columnLetters(width - 1)})`,
          sheetRow.row,
        )
      }
      return { row: sheetRow.row, values: Array.from({ length: width }, (_, i) => sheetRow.values[i] ?? null) }
    }
    const rows = async function* (): AsyncGenerator<ImportRow> {
      try {
        if (!options.header) yield toRow(first.value)
        for await (const sheetRow of stream) yield toRow(sheetRow)
      } catch (err) {
        // malformed XML or a damaged zip part, partway through the sheet
        throw err instanceof ImportFileError ? err : new ImportFileError(`This workbook couldn't be read: ${(err as Error).message}`)
      } finally {
        await zip.close()
      }
    }
    return { columns, sheets: book.sheets.map((s) => s.name), rows: rows(), close: () => zip.close() }
  } catch (err) {
    await zip.close()
    throw err instanceof ImportFileError ? err : new ImportFileError(NOT_XLSX)
  }
}

// ---- The small parts

const attr = (tag: SaxesTagNS, local: string): string | undefined => {
  for (const name in tag.attributes) if (tag.attributes[name].local === local) return tag.attributes[name].value
  return undefined
}

async function parsePart(
  zip: ZipFile,
  part: string,
  handlers: { open?: (tag: SaxesTagNS) => void; close?: (tag: SaxesTagNS) => void; text?: (text: string) => void },
): Promise<void> {
  const parser = new SaxesParser({ xmlns: true, position: false })
  if (handlers.open) parser.on('opentag', handlers.open)
  if (handlers.close) parser.on('closetag', handlers.close)
  if (handlers.text) {
    parser.on('text', handlers.text)
    parser.on('cdata', handlers.text)
  }
  const decoder = new TextDecoder()
  for await (const chunk of zip.read(part)) parser.write(decoder.decode(chunk, { stream: true }))
  parser.write(decoder.decode())
  parser.close()
}

// Each relationship's id → its type and the part it points to.
async function relationships(zip: ZipFile, part: string): Promise<Map<string, { type: string; target: string }>> {
  const rels = path.posix.join(path.posix.dirname(part), '_rels', `${path.posix.basename(part)}.rels`)
  const found = new Map<string, { type: string; target: string }>()
  if (!zip.has(rels)) return found
  await parsePart(zip, rels, {
    open: (tag) => {
      if (tag.local !== 'Relationship' || attr(tag, 'TargetMode') === 'External') return
      const id = attr(tag, 'Id')
      const target = attr(tag, 'Target')
      if (!id || !target) return
      const resolved = target.startsWith('/') ? target.slice(1) : path.posix.normalize(path.posix.join(path.posix.dirname(part), target))
      found.set(id, { type: attr(tag, 'Type') ?? '', target: resolved })
    },
  })
  return found
}

const ofType = (rels: Map<string, { type: string; target: string }>, type: string) =>
  [...rels.values()].find((rel) => rel.type.endsWith(`/${type}`))?.target

async function readWorkbook(zip: ZipFile): Promise<Workbook> {
  const workbookPart = ofType(await relationships(zip, ''), 'officeDocument') ?? 'xl/workbook.xml'
  if (!zip.has(workbookPart)) throw new ImportFileError(NOT_XLSX)
  const rels = await relationships(zip, workbookPart)

  const sheets: { name: string; part: string }[] = []
  let date1904 = false
  await parsePart(zip, workbookPart, {
    open: (tag) => {
      if (tag.local === 'workbookPr') date1904 = ['1', 'true'].includes(attr(tag, 'date1904') ?? '')
      if (tag.local !== 'sheet') return
      const part = rels.get(attr(tag, 'id') ?? '')?.target
      if (part) sheets.push({ name: attr(tag, 'name') ?? '', part })
    },
  })
  if (sheets.length === 0) throw new ImportFileError(NOT_XLSX)

  const stylesPart = ofType(rels, 'styles')
  const sharedPart = ofType(rels, 'sharedStrings')
  return {
    sheets,
    date1904,
    styles: stylesPart && zip.has(stylesPart) ? await readStyles(zip, stylesPart) : [],
    shared: sharedPart && zip.has(sharedPart) ? await readSharedStrings(zip, sharedPart) : { get: () => undefined },
  }
}

// Which cell styles show numbers as dates or times.
async function readStyles(zip: ZipFile, part: string): Promise<(DateFormat | undefined)[]> {
  const custom = new Map<number, string>()
  const formatIds: number[] = []
  let inCellXfs = false
  await parsePart(zip, part, {
    open: (tag) => {
      if (tag.local === 'numFmt') custom.set(Number(attr(tag, 'numFmtId')), attr(tag, 'formatCode') ?? '')
      if (tag.local === 'cellXfs') inCellXfs = true
      if (tag.local === 'xf' && inCellXfs) formatIds.push(Number(attr(tag, 'numFmtId') ?? 0))
    },
    close: (tag) => {
      if (tag.local === 'cellXfs') inCellXfs = false
    },
  })
  return formatIds.map((id) => dateFormat(id, custom.get(id)))
}

const BUILT_IN_DATES = new Set([14, 15, 16, 17, 27, 28, 29, 30, 31, 34, 35, 36, 50, 51, 52, 53, 54, 57, 58])
const BUILT_IN_TIMES = new Set([18, 19, 20, 21, 32, 33, 45, 46, 47, 55, 56])

export function dateFormat(id: number, code: string | undefined): DateFormat | undefined {
  if (id === 22) return 'datetime'
  if (BUILT_IN_DATES.has(id)) return 'date'
  if (BUILT_IN_TIMES.has(id)) return 'time'
  if (code === undefined) return undefined
  const bare = code
    .split(';')[0] // the section for positive numbers
    .replace(/"[^"]*"/g, '') // quoted text
    .replace(/\\./g, '') // escaped characters
    .replace(/\[(?![hms]+\])[^\]]*\]/gi, '') // colors, conditions and locales; [h] [mm] [ss] are elapsed time
    .replace(/[_*]./g, '') // padding and fill
  const time = /[hs]/i.test(bare) || /am\/pm|a\/p/i.test(bare)
  const date = /[dy]/i.test(bare) || (/m/i.test(bare) && !time)
  return date && time ? 'datetime' : date ? 'date' : time ? 'time' : undefined
}

// Every shared string as UTF-8 in one buffer, with where each ends. A million short strings
// take about 20 MB this way, outside the JavaScript heap; as separate strings they take
// several times that, and a bigger heap lets the garbage of reading the sheet pile up higher
// before it is collected. They are joined in batches, so the XML text is let go as it is read.
interface SharedStrings {
  get(index: number): string | undefined
}

const SHARED_BATCH = 10_000

async function readSharedStrings(zip: ZipFile, part: string): Promise<SharedStrings> {
  const blocks: Buffer[] = []
  let batch: string[] = []
  let ends = new Uint32Array(SHARED_BATCH)
  let count = 0
  let size = 0
  let current = ''
  let inT = false
  let phonetic = 0 // inside <rPh>: reading hints, not the text
  await parsePart(zip, part, {
    open: (tag) => {
      if (tag.local === 'si') current = ''
      else if (tag.local === 'rPh') phonetic++
      else if (tag.local === 't') inT = true
    },
    close: (tag) => {
      if (tag.local === 'si') {
        const text = unescapeXstring(current)
        batch.push(text)
        size += Buffer.byteLength(text)
        if (count === ends.length) {
          const grown = new Uint32Array(ends.length * 2)
          grown.set(ends)
          ends = grown
        }
        ends[count++] = size
        if (batch.length === SHARED_BATCH) {
          blocks.push(Buffer.from(batch.join('')))
          batch = []
        }
      } else if (tag.local === 'rPh') phonetic--
      else if (tag.local === 't') inT = false
    },
    text: (text) => {
      if (inT && phonetic === 0) current += text
    },
  })
  blocks.push(Buffer.from(batch.join('')))
  const all = Buffer.concat(blocks)
  return {
    get: (index) => (Number.isInteger(index) && index >= 0 && index < count ? all.toString('utf8', index === 0 ? 0 : ends[index - 1], ends[index]) : undefined),
  }
}

// Excel writes characters XML can't hold as _xHHHH_ (a CR as _x000D_).
const unescapeXstring = (text: string) => text.replace(/_x([0-9A-Fa-f]{4})_/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))

// ---- The sheet

async function* sheetRows(zip: ZipFile, part: string, book: Workbook): AsyncGenerator<SheetRow> {
  const out: SheetRow[] = []
  let row: SheetRow | undefined
  let lastRow = 0
  let column = -1
  let type = 'n'
  let style = 0
  let value = ''
  let hasValue = false
  let inline = ''
  let inV = false
  let inT = false
  let inIs = false
  let phonetic = 0

  const parser = new SaxesParser({ xmlns: true, position: false })
  parser.on('opentag', (tag) => {
    switch (tag.local) {
      case 'row': {
        const r = Number(attr(tag, 'r'))
        lastRow = Number.isInteger(r) && r > 0 ? r : lastRow + 1
        row = { row: lastRow, values: [] }
        column = -1
        break
      }
      case 'c': {
        const ref = attr(tag, 'r')
        column = ref ? columnIndex(ref) : column + 1
        type = attr(tag, 't') ?? 'n'
        style = Number(attr(tag, 's') ?? 0)
        value = ''
        hasValue = false
        inline = ''
        break
      }
      case 'v':
        inV = true
        hasValue = true
        break
      case 'is':
        inIs = true
        break
      case 't':
        inT = true
        break
      case 'rPh':
        phonetic++
        break
    }
  })
  const onText = (text: string) => {
    if (inV) value += text
    else if (inIs && inT && phonetic === 0) inline += text
  }
  parser.on('text', onText)
  parser.on('cdata', onText)
  parser.on('closetag', (tag) => {
    switch (tag.local) {
      case 'v':
        inV = false
        break
      case 'is':
        inIs = false
        break
      case 't':
        inT = false
        break
      case 'rPh':
        phonetic--
        break
      case 'c': {
        if (!row) break
        const cell = cellValue(row.row, column, type, style, hasValue ? value : undefined, inline, book)
        if (cell !== null) row.values[column] = cell
        break
      }
      case 'row':
        if (row && row.values.length > 0) out.push(row) // rows with no values are skipped
        row = undefined
        break
    }
  })

  const decoder = new TextDecoder()
  for await (const chunk of zip.read(part)) {
    parser.write(decoder.decode(chunk, { stream: true }))
    yield* out.splice(0)
  }
  parser.write(decoder.decode())
  parser.close()
  yield* out.splice(0)
}

function cellValue(
  row: number,
  column: number,
  type: string,
  style: number,
  v: string | undefined,
  inline: string,
  book: Workbook,
): string | null {
  switch (type) {
    case 's': {
      const text = v === undefined ? undefined : book.shared.get(Number(v))
      return text ?? null
    }
    case 'inlineStr':
      return unescapeXstring(inline)
    case 'str':
      return v === undefined ? null : unescapeXstring(v)
    case 'b':
      return v === undefined ? null : v.trim() === '1' ? 'true' : 'false'
    case 'e':
      throw new ImportFileError(`Row ${row}, column ${columnLetters(column)} holds an Excel error (${v ?? ''})`, row, columnLetters(column))
    case 'd':
      return v === undefined ? null : isoDate(v)
    default: {
      if (v === undefined || v.trim() === '') return null
      const format = book.styles[style]
      const serial = Number(v)
      if (format && Number.isFinite(serial)) {
        const date = excelDate(serial, book.date1904, format)
        if (date) return date
      }
      return v.trim()
    }
  }
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0')

function clock(ms: number): string {
  const time = `${pad(Math.floor(ms / 3_600_000) % 24)}:${pad(Math.floor(ms / 60_000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}`
  return ms % 1000 ? `${time}.${pad(ms % 1000, 3)}` : time
}

// A serial day number as Excel shows it. In the 1900 system Excel counts a 29 February
// 1900 that never was, so serials before 61 are one day off from those after.
function excelDate(serial: number, date1904: boolean, format: DateFormat): string | undefined {
  const ms = Math.round(serial * 86_400_000)
  if (format === 'time' && serial >= 0 && serial < 1) return clock(ms)
  const base = date1904 ? Date.UTC(1904, 0, 1) : serial < 61 ? Date.UTC(1899, 11, 31) : Date.UTC(1899, 11, 30)
  const when = new Date(base + ms)
  if (!Number.isFinite(when.getTime()) || when.getUTCFullYear() > 9999) return undefined
  const day = `${pad(when.getUTCFullYear(), 4)}-${pad(when.getUTCMonth() + 1)}-${pad(when.getUTCDate())}`
  const msOfDay = ((ms % 86_400_000) + 86_400_000) % 86_400_000
  if (format === 'date' && msOfDay === 0) return day
  return `${day} ${clock(msOfDay)}`
}

// t="d" cells hold ISO 8601 text.
function isoDate(text: string): string {
  const [day, time] = text.trim().replace(/Z$/, '').split('T')
  if (!time || /^00:00(:00(\.0+)?)?$/.test(time)) return day
  return `${day} ${time}`
}

// "C5" → 2
function columnIndex(ref: string): number {
  let index = 0
  for (const c of ref) {
    const code = c.charCodeAt(0)
    if (code < 65 || code > 90) break
    index = index * 26 + (code - 64)
  }
  return index - 1
}

// 2 → "C"
function columnLetters(index: number): string {
  let letters = ''
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters
  return letters
}
