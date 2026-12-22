// What every import reader gives (SPEC-data-import.md): a header, then rows of the text
// Postgres will convert, with NULL kept apart from empty text.

export type ImportFormat = 'csv' | 'tsv' | 'xlsx' | 'json'
export const IMPORT_FORMATS: readonly ImportFormat[] = ['csv', 'tsv', 'xlsx', 'json']

export interface ImportOptions {
  format: ImportFormat
  header: boolean // CSV, TSV and Excel; JSON's keys are its header
  delimiter?: string // CSV: detected when not given
  sheet?: string // Excel: the first sheet when not given
}

// Excel's and JSON's own types, used only to guess a new table's column types.
export type ValueKind = 'number' | 'boolean' | 'date' | 'datetime' | 'json' | 'text'

export interface ImportRow {
  // Where the user finds the row: its line (CSV, TSV), its sheet row (Excel), its position (JSON).
  row: number
  values: (string | null)[]
  kinds?: (ValueKind | undefined)[]
}

export interface ImportSource {
  columns: string[]
  rows: AsyncGenerator<ImportRow>
}

// A problem with the file itself; its message is shown to the user as it is.
export class ImportFileError extends Error {
  constructor(message: string, readonly row?: number, readonly column?: string) {
    super(message)
    this.name = 'ImportFileError'
  }
}

// Columns of a file without a header row.
export const numberedColumns = (count: number): string[] => Array.from({ length: count }, (_, i) => `column_${i + 1}`)
