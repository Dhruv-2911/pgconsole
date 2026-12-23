import type { ColumnMetadata } from '@/components/sql-editor/hooks/useEditorTabs'
import { createWriter } from './export/formats'
import { categoryForTypeName, type ExportColumn } from './export/types'

export type ExportFormat = 'csv' | 'tsv' | 'json' | 'markdown' | 'xlsx'

export const EXPORT_FORMATS: Array<{
  value: ExportFormat
  label: string
  extension: string
  mimeType: string
}> = [
  { value: 'csv', label: 'CSV', extension: 'csv', mimeType: 'text/csv;charset=utf-8;' },
  { value: 'tsv', label: 'TSV', extension: 'tsv', mimeType: 'text/tab-separated-values;charset=utf-8;' },
  { value: 'json', label: 'JSON', extension: 'json', mimeType: 'application/json;charset=utf-8;' },
  { value: 'markdown', label: 'Markdown', extension: 'md', mimeType: 'text/markdown;charset=utf-8;' },
  { value: 'xlsx', label: 'Excel', extension: 'xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
]

type GridColumn = Pick<ColumnMetadata, 'name'> & { type?: string }

// The grid's export. The text formats take every column as text, so their output is what
// it has always been; Excel uses the grid's column types for number cells.
export function serializeExportBytes(
  columns: GridColumn[],
  rows: Record<string, unknown>[],
  format: ExportFormat
): Uint8Array<ArrayBuffer> {
  const writer = createWriter(format, writerColumns(columns, format))
  return concat([writer.begin(), ...rows.map((row) => writer.row(columns.map((col) => row[col.name]))), writer.end()])
}

function writerColumns(columns: GridColumn[], format: ExportFormat): ExportColumn[] {
  return columns.map((col) => ({
    name: col.name,
    category: format === 'xlsx' ? categoryForTypeName(col.type ?? '') : 'text',
  }))
}

function concat(chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(chunks.reduce((n, chunk) => n + chunk.length, 0))
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  return bytes
}

// The same bytes for rows that come in batches, as values in column order (a result the
// backend kept, fetched a page at a time), without holding every row: one part per batch.
export async function serializeExportBatches(
  columns: GridColumn[],
  batches: AsyncIterable<unknown[][]>,
  format: ExportFormat
): Promise<{ parts: Uint8Array<ArrayBuffer>[]; rows: number }> {
  const writer = createWriter(format, writerColumns(columns, format))
  const parts = [concat([writer.begin()])]
  let rows = 0
  for await (const batch of batches) {
    parts.push(concat(batch.map((values) => writer.row(values))))
    rows += batch.length
  }
  parts.push(concat([writer.end()]))
  return { parts, rows }
}

export function serializeExport(
  columns: GridColumn[],
  rows: Record<string, unknown>[],
  format: Exclude<ExportFormat, 'xlsx'>
): string {
  return new TextDecoder().decode(serializeExportBytes(columns, rows, format))
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}

export function downloadText(content: string, filename: string, mimeType: string) {
  downloadBlob(new Blob([content], { type: mimeType }), filename)
}

export function exportRows(
  columns: GridColumn[],
  rows: Record<string, unknown>[],
  filename: string,
  format: ExportFormat
) {
  const exportFormat = EXPORT_FORMATS.find((item) => item.value === format)
  if (!exportFormat) return

  downloadBlob(new Blob([serializeExportBytes(columns, rows, format)], { type: exportFormat.mimeType }), filename)
}

export async function exportRowBatches(
  columns: GridColumn[],
  batches: AsyncIterable<unknown[][]>,
  filename: string,
  format: ExportFormat
): Promise<number> {
  const exportFormat = EXPORT_FORMATS.find((item) => item.value === format)
  if (!exportFormat) return 0

  const { parts, rows } = await serializeExportBatches(columns, batches, format)
  downloadBlob(new Blob(parts, { type: exportFormat.mimeType }), filename)
  return rows
}

export function exportToCsv(
  columns: Array<Pick<ColumnMetadata, 'name'>>,
  rows: Record<string, unknown>[],
  filename: string
) {
  exportRows(columns, rows, filename, 'csv')
}
