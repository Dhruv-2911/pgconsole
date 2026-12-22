import Papa from 'papaparse'
import type { ColumnCategory, ExportColumn, ExportWriter } from './types'
import { createXlsxWriter } from './xlsx'

export type ExportFormat = 'csv' | 'tsv' | 'json' | 'markdown' | 'sql' | 'xlsx'

// The table an SQL export inserts into, and an Excel sheet is named after.
export interface ExportTarget {
  schema: string
  table: string
}

export interface WriterOptions {
  // Lowered in tests; Excel's own limit otherwise.
  excelRowLimit?: number
  // CSV and TSV: write empty text as "" so it differs from NULL (an empty field), as
  // COPY … CSV does. For values with real NULLs (file exports); the grid's NULLs are ''.
  quoteEmptyText?: boolean
}

const encoder = new TextEncoder()
const bytes = (text: string) => encoder.encode(text)

export function createWriter(format: ExportFormat, columns: ExportColumn[], target?: ExportTarget, options: WriterOptions = {}): ExportWriter {
  switch (format) {
    case 'csv':
      return delimitedWriter(columns, ',', options.quoteEmptyText)
    case 'tsv':
      return delimitedWriter(columns, '\t', options.quoteEmptyText)
    case 'json':
      return jsonWriter(columns)
    case 'markdown':
      return markdownWriter(columns)
    case 'sql':
      if (!target) throw new Error('An SQL export needs a table to insert into')
      return sqlWriter(columns, target)
    case 'xlsx':
      return createXlsxWriter(columns, target?.table ?? 'query', options.excelRowLimit)
  }
}

const isNumber = (category: ColumnCategory) => category === 'integer' || category === 'float' || category === 'numeric'
// Postgres prints numbers JSON and SQL accept as they are, except NaN and ±Infinity.
const isFiniteNumber = (text: string) => text.trim() !== '' && Number.isFinite(Number(text))

// ---- CSV and TSV

// A spreadsheet runs a cell starting with one of these as a formula; a leading ' keeps it text.
function guardFormula(value: string): string {
  return /^[\s]*[=+\-@\t\r]/.test(value) ? `'${value}` : value
}

function delimitedWriter(columns: ExportColumn[], delimiter: ',' | '\t', quoteEmptyText = false): ExportWriter {
  // papaparse writes null as an empty field and never passes it to quotes().
  const quotes = quoteEmptyText ? (value: unknown) => value === '' : false
  const line = (cells: unknown[]) => Papa.unparse([cells], { delimiter, quotes })
  let rows = 0
  return {
    begin: () => bytes(line(columns.map((column) => guardFormula(column.name)))),
    row: (values) => {
      rows++
      return bytes(`\r\n${line(columns.map((column, i) => {
        const value = values[i]
        return column.category === 'text' && typeof value === 'string' ? guardFormula(value) : value
      }))}`)
    },
    // papaparse ends a header with no rows with a line break; the grid's export always did.
    end: () => bytes(rows === 0 ? '\r\n' : ''),
  }
}

// ---- JSON

function normalizeJsonValue(value: unknown): unknown {
  if (value === undefined) return null
  if (typeof value === 'bigint') return value.toString()
  if (value instanceof Date) return value.toISOString()
  return value
}

function jsonValue(category: ColumnCategory, value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'string') {
    if (isNumber(category) && isFiniteNumber(value)) return value
    if (category === 'boolean' && (value === 't' || value === 'true')) return 'true'
    if (category === 'boolean' && (value === 'f' || value === 'false')) return 'false'
    if (category === 'json') return value
  }
  return JSON.stringify(normalizeJsonValue(value), null, 2)
}

// The second `id` becomes `id_2` (or the next suffix no column has), so no value is lost.
function uniqueNames(names: string[]): string[] {
  const taken = new Set(names)
  const seen = new Set<string>()
  return names.map((name) => {
    if (!seen.has(name)) {
      seen.add(name)
      return name
    }
    let n = 2
    while (taken.has(`${name}_${n}`)) n++
    taken.add(`${name}_${n}`)
    return `${name}_${n}`
  })
}

const indent = (text: string, prefix: string) => text.split('\n').join(`\n${prefix}`)

// Writes what JSON.stringify(rows, null, 2) writes, one row at a time, except that numbers
// keep every digit Postgres printed.
function jsonWriter(columns: ExportColumn[]): ExportWriter {
  const keys = uniqueNames(columns.map((column) => column.name)).map((name) => JSON.stringify(name))
  let rows = 0
  return {
    begin: () => bytes('['),
    row: (values) => {
      const fields = columns.map((column, i) => `  ${keys[i]}: ${indent(jsonValue(column.category, values[i]), '  ')}`)
      const object = fields.length > 0 ? `{\n${fields.join(',\n')}\n}` : '{}'
      return bytes(`${rows++ === 0 ? '\n' : ',\n'}  ${indent(object, '  ')}`)
    },
    end: () => bytes(rows === 0 ? ']\n' : '\n]\n'),
  }
}

// ---- Markdown

function markdownCell(value: unknown): string {
  if (value === null) return 'null'
  if (value === undefined) return ''
  return String(value)
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
}

function markdownWriter(columns: ExportColumn[]): ExportWriter {
  const line = (cells: string[]) => `| ${cells.join(' | ')} |`
  return {
    begin: () => bytes(`${line(columns.map((column) => markdownCell(column.name)))}\n${line(columns.map(() => '---'))}`),
    row: (values) => bytes(`\n${line(columns.map((_, i) => markdownCell(values[i])))}`),
    end: () => bytes('\n'),
  }
}

// ---- SQL INSERT

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`

function sqlLiteral(category: ColumnCategory, value: unknown): string {
  if (value === null || value === undefined) return 'NULL'
  const text = String(value)
  if (isNumber(category) && isFiniteNumber(text)) return text
  if (category === 'boolean' && (text === 't' || text === 'true')) return 'true'
  if (category === 'boolean' && (text === 'f' || text === 'false')) return 'false'
  return `'${text.replaceAll("'", "''")}'`
}

// One statement per row, as Navicat writes them: the schema-qualified table and its columns.
function sqlWriter(columns: ExportColumn[], target: ExportTarget): ExportWriter {
  const insert = `INSERT INTO ${quoteIdent(target.schema)}.${quoteIdent(target.table)} (${columns.map((column) => quoteIdent(column.name)).join(', ')}) VALUES (`
  return {
    begin: () => bytes(''),
    row: (values) => bytes(`${insert}${columns.map((column, i) => sqlLiteral(column.category, values[i])).join(', ')});\n`),
    end: () => bytes(''),
  }
}
