import { ImportFileError, numberedColumns, type ImportRow, type ImportSource } from './types'

// CSV and TSV as Export writes them (RFC 4180): our own parser, because papaparse doesn't
// say whether a field was quoted, and `""` (empty text) must stay apart from an empty
// field (NULL), as `COPY … CSV` keeps them.

export const CSV_DELIMITERS = [',', ';', '\t', '|']
const SAMPLE_CHARS = 64 * 1024
const NOT_UTF8 = "This file isn't UTF-8 text. In Excel, save it as CSV UTF-8."

// What Export's formula guard puts a ' before (guardFormula in src/lib/export/formats.ts).
const GUARDED = /^[\s]*[=+\-@\t\r]/

export function removeFormulaGuard(value: string): string {
  return value.startsWith("'") && GUARDED.test(value.slice(1)) ? value.slice(1) : value
}

interface ParsedRecord {
  line: number // the line it starts on
  fields: (string | null)[]
  blank: boolean // an empty line
}

// Characters in, records out; its state carries over between chunks.
class DelimitedParser {
  private field = ''
  private fieldStarted = false
  private quoted = false // the field started with a quote: it is text, even when empty
  private inQuotes = false
  private quoteSeen = false // a quote inside quotes: the closing one, or the first of ""
  private fields: (string | null)[] = []
  private started = false // the record has a character
  private lastCR = false // a following LF belongs to this CR
  private line = 1
  private recordLine = 1

  constructor(private readonly delimiter: string) {}

  push(text: string, out: ParsedRecord[]): void {
    for (let i = 0; i < text.length; i++) {
      const c = text[i]
      const afterCR = this.lastCR
      this.lastCR = false
      if (this.quoteSeen) {
        this.quoteSeen = false
        if (c === '"') {
          this.field += '"'
          continue
        }
        this.inQuotes = false // that quote closed the field
      }
      if (this.inQuotes) {
        if (c === '"') {
          this.quoteSeen = true
          continue
        }
        if (c === '\r') {
          this.line++
          this.lastCR = true
        } else if (c === '\n' && !afterCR) {
          this.line++
        }
        this.field += c
        continue
      }
      if (c === '\n' && afterCR) continue // the LF of a CRLF that ended the record
      if (c === '\r' || c === '\n') {
        this.lastCR = c === '\r'
        this.endRecord(out)
        this.line++
        this.recordLine = this.line
        continue
      }
      this.started = true
      if (c === this.delimiter) {
        this.endField()
      } else if (c === '"' && !this.fieldStarted) {
        this.inQuotes = true
        this.quoted = true
        this.fieldStarted = true
      } else {
        this.field += c
        this.fieldStarted = true
      }
    }
  }

  end(out: ParsedRecord[]): void {
    if (this.inQuotes && !this.quoteSeen) {
      throw new ImportFileError(`Row ${this.recordLine} has a quote that isn't closed`, this.recordLine)
    }
    this.inQuotes = false
    this.quoteSeen = false
    if (this.started) this.endRecord(out)
  }

  private endField(): void {
    this.fields.push(this.quoted ? this.field : this.field === '' ? null : this.field)
    this.field = ''
    this.fieldStarted = false
    this.quoted = false
  }

  private endRecord(out: ParsedRecord[]): void {
    const blank = !this.started
    if (blank) this.fields.push(null)
    else this.endField()
    out.push({ line: this.recordLine, fields: this.fields, blank })
    this.fields = []
    this.started = false
  }
}

// The candidate whose records most often have the first record's field count (two or
// more); `,` when none splits the first record.
export function detectDelimiter(sample: string): string {
  let best = ','
  let bestScore = 0
  for (const delimiter of CSV_DELIMITERS) {
    const records: ParsedRecord[] = []
    const parser = new DelimitedParser(delimiter)
    parser.push(sample, records)
    try {
      parser.end(records)
    } catch {
      // a quote cut off where the sample ends
    }
    const counts = records.filter((r) => !r.blank).map((r) => r.fields.length)
    const score = counts[0] >= 2 ? counts.filter((n) => n === counts[0]).length : 0
    if (score > bestScore) {
      best = delimiter
      bestScore = score
    }
  }
  return best
}

async function* decodeUtf8(bytes: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true }) // skips a byte-order mark
  const decode = (chunk?: Uint8Array) => {
    try {
      return chunk ? decoder.decode(chunk, { stream: true }) : decoder.decode()
    } catch {
      throw new ImportFileError(NOT_UTF8)
    }
  }
  for await (const chunk of bytes) {
    const text = decode(chunk)
    if (text) yield text
  }
  const rest = decode()
  if (rest) yield rest
}

// Records in file order. Blank lines are held back until a record follows, so blank lines
// at the end of the file are dropped.
async function* records(text: AsyncIterator<string>, sample: string[], delimiter: string): AsyncGenerator<ParsedRecord> {
  const parser = new DelimitedParser(delimiter)
  const out: ParsedRecord[] = []
  const blanks: ParsedRecord[] = []
  function* drain(): Generator<ParsedRecord> {
    for (const record of out) {
      if (record.blank) {
        blanks.push(record)
        continue
      }
      yield* blanks.splice(0)
      yield record
    }
    out.length = 0
  }
  for (const chunk of sample) {
    parser.push(chunk, out)
    yield* drain()
  }
  for (let next = await text.next(); !next.done; next = await text.next()) {
    parser.push(next.value, out)
    yield* drain()
  }
  parser.end(out)
  yield* drain()
}

export interface DelimitedSource extends ImportSource {
  delimiter: string
}

export async function readDelimited(
  bytes: AsyncIterable<Uint8Array>,
  options: { header: boolean; delimiter?: string },
): Promise<DelimitedSource> {
  const text = decodeUtf8(bytes)[Symbol.asyncIterator]()
  const sample: string[] = []
  if (!options.delimiter) {
    for (let size = 0; size < SAMPLE_CHARS; ) {
      const next = await text.next()
      if (next.done) break
      sample.push(next.value)
      size += next.value.length
    }
  }
  const delimiter = options.delimiter ?? detectDelimiter(sample.join(''))
  const all = records(text, sample, delimiter)
  const first = await all.next()
  if (first.done) throw new ImportFileError('The file is empty')

  const width = first.value.fields.length
  const columns = options.header
    ? first.value.fields.map((name) => removeFormulaGuard(name ?? ''))
    : numberedColumns(width)
  const toRow = (record: ParsedRecord): ImportRow => {
    if (record.fields.length !== width) {
      const fields = `${record.fields.length} field${record.fields.length === 1 ? '' : 's'}`
      throw new ImportFileError(`Row ${record.line} has ${fields}; ${options.header ? 'the header' : 'the first row'} has ${width}`, record.line)
    }
    return { row: record.line, values: record.fields.map((value) => (value === null ? null : removeFormulaGuard(value))) }
  }
  async function* rows(): AsyncGenerator<ImportRow> {
    if (!options.header) yield toRow(first.value)
    for await (const record of all) yield toRow(record)
  }
  return { columns, delimiter, rows: rows() }
}
