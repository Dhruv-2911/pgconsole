import type { ColumnMetadata } from '@/components/sql-editor/hooks/useEditorTabs'
import { createWriter } from './export/formats'

export type ExportFormat = 'csv' | 'tsv' | 'json' | 'markdown'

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
]

// The grid's export: every column as text, so its output is what it has always been.
export function serializeExport(
  columns: Array<Pick<ColumnMetadata, 'name'>>,
  rows: Record<string, unknown>[],
  format: ExportFormat
): string {
  const writer = createWriter(format, columns.map((col) => ({ name: col.name, category: 'text' as const })))
  const decoder = new TextDecoder()
  const chunks = [writer.begin(), ...rows.map((row) => writer.row(columns.map((col) => row[col.name]))), writer.end()]
  return chunks.map((chunk) => decoder.decode(chunk)).join('')
}

export function downloadText(content: string, filename: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType })

  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}

export function exportRows(
  columns: Array<Pick<ColumnMetadata, 'name'>>,
  rows: Record<string, unknown>[],
  filename: string,
  format: ExportFormat
) {
  const exportFormat = EXPORT_FORMATS.find((item) => item.value === format)
  if (!exportFormat) return

  downloadText(serializeExport(columns, rows, format), filename, exportFormat.mimeType)
}

export function exportToCsv(
  columns: Array<Pick<ColumnMetadata, 'name'>>,
  rows: Record<string, unknown>[],
  filename: string
) {
  exportRows(columns, rows, filename, 'csv')
}
