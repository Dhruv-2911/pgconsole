// One line of COPY … FROM stdin data in text format, the format pg_dump writes
// (https://www.postgresql.org/docs/current/sql-copy.html, "Text Format"): fields between tabs,
// \N for NULL, and backslash escapes. The values stay text; Postgres converts them to their
// columns' types, as in the import (SPEC-sql-files.md).
import { ImportFileError, type ImportRow } from '../import/types'

const TAB = 9
const BACKSLASH = 92
const N = 78
const X = 120

const ESCAPES: Record<number, string> = { 98: '\b', 102: '\f', 110: '\n', 114: '\r', 116: '\t', 118: '\v' }

const isOctal = (c: number) => c >= 48 && c <= 55
const hexValue = (c: number) => (c >= 48 && c <= 57 ? c - 48 : c >= 97 && c <= 102 ? c - 87 : c >= 65 && c <= 70 ? c - 55 : -1)

// Kept as \uFEFF if the bytes spell one.
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

// A row the file gets wrong: the COPY fails, as Postgres would fail it
const rowError = (line: number, message: string) => new ImportFileError(`Line ${line.toLocaleString('en-US')}: ${message}`, line)

const plural = (n: number, word: string) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`

export function decodeCopyLine(text: string, line: number, columnCount: number): ImportRow {
  const values: (string | null)[] = []
  const bytes: number[] = [] // from octal and \x escapes, decoded together as UTF-8
  let value = '' // the field so far
  let start = 0 // the field's first character
  let from = 0 // the first character not yet in value
  let at = 0

  const addBytes = () => {
    if (bytes.length === 0) return
    try {
      value += utf8.decode(Uint8Array.from(bytes))
    } catch {
      throw rowError(line, "COPY data isn't UTF-8 text")
    }
    bytes.length = 0
  }

  for (;;) {
    while (at < text.length && text.charCodeAt(at) !== TAB && text.charCodeAt(at) !== BACKSLASH) at++
    if (at > from) {
      addBytes()
      value += text.slice(from, at)
    }
    if (at >= text.length || text.charCodeAt(at) === TAB) {
      addBytes()
      // NULL is the field \N as written; \\N is the text \N
      values.push(at - start === 2 && text.charCodeAt(start) === BACKSLASH && text.charCodeAt(start + 1) === N ? null : value)
      if (at >= text.length) break
      start = from = ++at
      value = ''
      continue
    }
    // A backslash: the character after it says what it is
    if (at + 1 >= text.length) throw rowError(line, 'a line of COPY data ends with a backslash')
    const c = text.charCodeAt(at + 1)
    let next = at + 2
    if (isOctal(c)) {
      let byte = c - 48
      for (let digits = 1; digits < 3 && next < text.length && isOctal(text.charCodeAt(next)); digits++) byte = byte * 8 + text.charCodeAt(next++) - 48
      bytes.push(byte & 0xff)
    } else if (c === X && next < text.length && hexValue(text.charCodeAt(next)) >= 0) {
      let byte = hexValue(text.charCodeAt(next++))
      if (next < text.length && hexValue(text.charCodeAt(next)) >= 0) byte = byte * 16 + hexValue(text.charCodeAt(next++))
      bytes.push(byte)
    } else {
      addBytes()
      value += ESCAPES[c] ?? text[at + 1]
    }
    at = from = next
  }

  if (values.length !== columnCount) {
    throw rowError(line, `COPY data has ${plural(values.length, 'field')}; the table has ${plural(columnCount, 'column')}`)
  }
  return { row: line, values }
}
