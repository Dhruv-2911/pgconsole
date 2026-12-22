// Exports to a file in the desktop app (SPEC-data-export.md): what the export dialog offers.
import type { ExportFormat } from './formats'
import { EXCEL_ROW_LIMIT } from './xlsx'

export type ExportFileSource =
  | { kind: 'table'; schema: string; table: string }
  | { kind: 'query'; sql: string; searchPath: string }

export interface FileFormat {
  value: ExportFormat
  label: string
  extension: string
}

const FILE_FORMATS: FileFormat[] = [
  { value: 'csv', label: 'CSV', extension: 'csv' },
  { value: 'tsv', label: 'TSV', extension: 'tsv' },
  { value: 'json', label: 'JSON', extension: 'json' },
  { value: 'markdown', label: 'Markdown', extension: 'md' },
  { value: 'xlsx', label: 'Excel', extension: 'xlsx' },
  { value: 'sql', label: 'SQL INSERT statements', extension: 'sql' },
]

// A query's rows have no table to insert into.
export function formatsFor(source: ExportFileSource): FileFormat[] {
  return source.kind === 'query' ? FILE_FORMATS.filter((f) => f.value !== 'sql') : FILE_FORMATS
}

// <schema>_<table>_<yyyy-mm-dd>.<ext> or query_<yyyy-mm-dd>.<ext>, in local time.
export function defaultFileName(source: ExportFileSource, format: ExportFormat, date = new Date()): string {
  const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  const extension = FILE_FORMATS.find((f) => f.value === format)!.extension
  const name = source.kind === 'table' ? `${source.schema}_${source.table}_${day}` : `query_${day}`
  // eslint-disable-next-line no-control-regex -- control characters can't be in a file name either
  return `${name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')}.${extension}`
}

// The table's estimated row count (GetTableInfo); -1 means Postgres has no estimate yet.
export function exceedsExcelLimit(estimate: bigint | undefined): boolean {
  return estimate !== undefined && estimate > BigInt(EXCEL_ROW_LIMIT)
}

export function excelLimitWarning(estimate: bigint): string {
  return `This table has about ${estimate.toLocaleString('en-US')} rows; Excel holds at most ${EXCEL_ROW_LIMIT.toLocaleString('en-US')}. Choose CSV to export all of them.`
}
