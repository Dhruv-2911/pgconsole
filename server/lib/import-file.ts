// Imports a CSV, TSV, Excel or JSON file into a table: the desktop app's backend only
// (SPEC-data-import.md). The file is read as it streams (JSON whole) and loaded in one
// transaction, in batches of INSERT … SELECT FROM unnest($1::text[], …): Postgres converts
// each value from text to its column's type, as COPY does. A bad value stops the import
// with its row and column, and nothing changes.
import { createReadStream } from 'node:fs'
import postgres from 'postgres'
import { createClient, type ConnectionDetails } from './db'
import { readDelimited } from './import/csv'
import { readXlsx } from './import/xlsx'
import { readJson } from './import/json'
import { guessTypes, GUESS_ROWS, type GuessedType } from './import/guess'
import { ImportFileError, type ImportOptions, type ImportRow, type ImportSource } from './import/types'
import { parseSql } from '../../src/lib/sql/core'

const PREVIEW_ROWS = 20
const DEFAULT_BATCH_LIMITS: BatchLimits = { rows: 1000, bytes: 1_000_000 }
const PROGRESS_INTERVAL_MS = 500
const CANCEL_GRACE_MS = 1000

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`
const count = (n: number) => n.toLocaleString('en-US')

export class ImportCancelledError extends Error {
  constructor() {
    super('The import was cancelled')
    this.name = 'ImportCancelledError'
  }
}

// ---- Opening the file

interface OpenFile {
  source: ImportSource
  sheets?: string[]
  delimiter?: string
  close(): Promise<void> // also when the rows weren't read to the end
}

async function openFile(filePath: string, options: ImportOptions): Promise<OpenFile> {
  switch (options.format) {
    case 'csv':
    case 'tsv': {
      const stream = createReadStream(filePath)
      try {
        const delimiter = options.format === 'tsv' ? '\t' : options.delimiter || undefined
        const source = await readDelimited(stream, { header: options.header, delimiter })
        return { source, delimiter: options.format === 'csv' ? source.delimiter : undefined, close: async () => void stream.destroy() }
      } catch (err) {
        stream.destroy()
        throw err
      }
    }
    case 'xlsx': {
      const source = await readXlsx(filePath, { header: options.header, sheet: options.sheet || undefined })
      return { source, sheets: source.sheets, close: () => source.close() }
    }
    case 'json':
      return { source: await readJson(filePath), close: async () => {} }
  }
}

// ---- Preview

export interface ImportPreview {
  columns: { name: string; type: GuessedType }[]
  rows: (string | null)[][]
  sheets: string[]
  delimiter?: string
}

export async function previewImport(filePath: string, options: ImportOptions): Promise<ImportPreview> {
  const file = await openFile(filePath, options)
  try {
    const rows: ImportRow[] = []
    for await (const row of file.source.rows) {
      rows.push(row)
      if (rows.length >= GUESS_ROWS) break
    }
    const types = guessTypes(file.source.columns.length, rows)
    return {
      columns: file.source.columns.map((name, i) => ({ name, type: types[i] })),
      rows: rows.slice(0, PREVIEW_ROWS).map((row) => row.values),
      sheets: file.sheets ?? [],
      delimiter: file.delimiter,
    }
  } finally {
    await file.close()
  }
}

// ---- Batches

export interface BatchLimits {
  rows: number
  bytes: number // of the values' text
}

// A batch ends at the row limit, or once its values reach the byte limit.
export async function* inBatches(rows: AsyncIterable<ImportRow>, limits: BatchLimits): AsyncGenerator<ImportRow[]> {
  let batch: ImportRow[] = []
  let bytes = 0
  for await (const row of rows) {
    batch.push(row)
    for (const value of row.values) bytes += value?.length ?? 0
    if (batch.length >= limits.rows || bytes >= limits.bytes) {
      yield batch
      batch = []
      bytes = 0
    }
  }
  if (batch.length > 0) yield batch
}

// ---- The import

export type ImportMode = 'append' | 'replace' | 'upsert'

export interface ImportColumn {
  name: string // the table's column
  fileColumn: number // the file column it takes, by position
  type?: string // a new table's column type
}

export interface ImportFileOptions {
  details: ConnectionDetails
  appUser: string
  filePath: string
  options: ImportOptions
  target: { schema: string; table: string; create: boolean }
  mode: ImportMode
  columns: ImportColumn[]
  signal: AbortSignal
  // Updated after every batch; onProgress is called after the first, then at most twice a second.
  progress: { rows: number }
  onProgress: () => void
  batchLimits?: BatchLimits
}

export interface Load {
  name: string
  type: string
  fileColumn: number
}

// A new table's type, as typed in the dialog, goes into CREATE TABLE and the casts, so it
// must parse as a column definition that is only a type: no default, constraint or collation.
async function checkTypeName(type: string): Promise<void> {
  let ok = false
  try {
    const { raw } = await parseSql(`CREATE TABLE t (c ${type})`)
    const create = raw.stmts.length === 1 ? (raw.stmts[0].stmt as { CreateStmt?: Record<string, unknown> }).CreateStmt : undefined
    const elements = create?.tableElts as { ColumnDef?: Record<string, unknown> }[] | undefined
    ok = create !== undefined && Object.keys(create).every((key) => ['relation', 'tableElts', 'oncommit'].includes(key))
      && elements?.length === 1 && elements[0].ColumnDef !== undefined
      && Object.keys(elements[0].ColumnDef).every((key) => ['colname', 'typeName', 'is_local', 'location'].includes(key))
  } catch {
    ok = false
  }
  if (!ok) throw new Error(`"${type}" isn't a type name`)
}

export interface CatalogColumn {
  name: string
  type: string
  identity: string // 'a' GENERATED ALWAYS, 'd' BY DEFAULT, '' neither
  generated: string // 's' for a generated column
  key: boolean
}

// A transaction of postgres.js, or the SQL file runner's session (server/lib/sql-file/run.ts).
type Session = Pick<postgres.TransactionSql, 'unsafe'>
interface Savepoints {
  savepoint(fn: (sql: Session) => Promise<unknown>): Promise<unknown>
}

export async function tableColumns(tx: Session, schema: string, table: string): Promise<CatalogColumn[] | undefined> {
  const [found] = await tx.unsafe(
    'SELECT c.oid, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2',
    [schema, table])
  if (!found || !['r', 'p'].includes(found.relkind as string)) return undefined
  return (await tx.unsafe(`
    SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attidentity AS identity, a.attgenerated AS generated,
      coalesce(a.attnum = ANY (i.indkey::int2[]), false) AS key
    FROM pg_attribute a LEFT JOIN pg_index i ON i.indrelid = a.attrelid AND i.indisprimary
    WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, [found.oid])) as unknown as CatalogColumn[]
}

export function insertSql(table: string, load: Load[], overriding: boolean, upsertKeys: string[] | undefined): string {
  const aliases = load.map((_, i) => `c${i + 1}`)
  let sql = `INSERT INTO ${table} (${load.map((c) => quoteIdent(c.name)).join(', ')})${overriding ? ' OVERRIDING SYSTEM VALUE' : ''}`
    + ` SELECT ${load.map((c, i) => `u.${aliases[i]}::${c.type}`).join(', ')}`
    + ` FROM unnest(${load.map((_, i) => `$${i + 1}::text[]`).join(', ')}) AS u(${aliases.join(', ')})`
  if (upsertKeys) {
    const updates = load.filter((c) => !upsertKeys.includes(c.name)).map((c) => `${quoteIdent(c.name)} = EXCLUDED.${quoteIdent(c.name)}`)
    sql += ` ON CONFLICT (${upsertKeys.map(quoteIdent).join(', ')}) ${updates.length > 0 ? `DO UPDATE SET ${updates.join(', ')}` : 'DO NOTHING'}`
  }
  return sql
}

const parameters = (load: Load[], rows: ImportRow[]) => load.map((c) => rows.map((row) => row.values[c.fileColumn]))

// A batch failed: its rows are tried one by one to find the first that fails, and that row's
// values one by one to find the column. Rows tried before it stay, as they would have in
// order; the transaction is rolled back anyway. A new table's types were guessed (or typed),
// so its message suggests text for the column. A SQL file's COPY data labels its rows Line.
export async function findBadRow(
  tx: Savepoints, sql: string, load: Load[], batch: ImportRow[], batchError: postgres.PostgresError, newTable: boolean, label = 'Row',
): Promise<Error> {
  for (const row of batch) {
    try {
      await tx.savepoint((sp) => sp.unsafe(sql, parameters(load, [row])))
    } catch (err) {
      if (!(err instanceof postgres.PostgresError)) return err as Error
      for (const column of load) {
        const value = row.values[column.fileColumn]
        if (value === null) continue
        try {
          await tx.savepoint((sp) => sp.unsafe(`SELECT $1::text::${column.type}`, [value]))
        } catch (castError) {
          if (!(castError instanceof postgres.PostgresError)) return castError as Error
          const hint = newTable ? `. To keep such values, choose the type text for "${column.name}".` : ''
          return new ImportFileError(`${label} ${count(row.row)}, column "${column.name}": ${castError.message}${hint}`, row.row, column.name)
        }
      }
      const column = err.column_name
      return new ImportFileError(`${label} ${count(row.row)}${column ? `, column "${column}"` : ''}: ${err.message}`, row.row, column)
    }
  }
  const first = batch[0].row
  return new ImportFileError(`${label}s ${count(first)}–${count(batch[batch.length - 1].row)}: ${batchError.message}`, first)
}

export async function importFile(options: ImportFileOptions): Promise<{ rows: number }> {
  const { details, appUser, filePath, target, mode, columns, signal, progress, onProgress } = options
  const limits = options.batchLimits ?? DEFAULT_BATCH_LIMITS
  const table = `${quoteIdent(target.schema)}.${quoteIdent(target.table)}`
  if (signal.aborted) throw new ImportCancelledError()
  if (columns.length === 0) throw new Error('Choose at least one column to import')
  const seen = new Set<string>()
  for (const [i, column] of columns.entries()) {
    if (column.name.trim() === '') throw new Error(`Column ${i + 1} needs a name`)
    if (seen.has(column.name)) throw new Error(`Column "${column.name}" is chosen twice`)
    seen.add(column.name)
    if (target.create) await checkTypeName(column.type ?? '')
  }

  const file = await openFile(filePath, options.options)
  const client = createClient(details, appUser)
  // Cancel stops the import at its next batch, inside the transaction, so it rolls back. A
  // statement still running gets a second, then its connection is ended, which rolls back too.
  let endTimer: ReturnType<typeof setTimeout> | undefined
  const cancel = () => { endTimer = setTimeout(() => void client.end({ timeout: 0 }), CANCEL_GRACE_MS) }
  signal.addEventListener('abort', cancel, { once: true })

  try {
    const width = file.source.columns.length
    const missing = columns.find((c) => !Number.isInteger(c.fileColumn) || c.fileColumn < 0 || c.fileColumn >= width)
    if (missing) throw new Error(`The file has no column ${missing.fileColumn + 1}`)

    await client.begin(async (tx) => {
      let load: Load[]
      let overriding = false
      let upsertKeys: string[] | undefined
      if (target.create) {
        load = columns.map((c) => ({ name: c.name, type: c.type!, fileColumn: c.fileColumn }))
        await tx.unsafe(`CREATE TABLE ${table} (${load.map((c) => `${quoteIdent(c.name)} ${c.type}`).join(', ')})`)
      } else {
        const catalog = await tableColumns(tx, target.schema, target.table)
        if (!catalog) throw new Error(`There is no table ${target.schema}.${target.table}`)
        load = columns.map((c) => {
          const found = catalog.find((column) => column.name === c.name)
          if (!found) throw new Error(`${target.schema}.${target.table} has no column "${c.name}"`)
          if (found.generated) throw new Error(`Column "${c.name}" is generated, so it can't take values from the file`)
          if (found.identity === 'a') overriding = true
          return { name: c.name, type: found.type, fileColumn: c.fileColumn }
        })
        if (mode === 'upsert') {
          upsertKeys = catalog.filter((column) => column.key).map((column) => column.name)
          if (upsertKeys.length === 0 || upsertKeys.some((key) => !seen.has(key))) {
            throw new Error("Upsert needs the table's primary key, with every key column matched")
          }
        }
      }
      if (mode === 'replace') await tx.unsafe(`DELETE FROM ${table}`)

      const sql = insertSql(table, load, overriding, upsertKeys)
      let reported = 0 // so the first batch is reported at once
      for await (const batch of inBatches(file.source.rows, limits)) {
        if (signal.aborted) throw new ImportCancelledError()
        try {
          await tx.savepoint((sp) => sp.unsafe(sql, parameters(load, batch)))
        } catch (err) {
          if (signal.aborted || !(err instanceof postgres.PostgresError)) throw err
          throw await findBadRow(tx, sql, load, batch, err, target.create)
        }
        progress.rows += batch.length
        if (Date.now() - reported >= PROGRESS_INTERVAL_MS) {
          reported = Date.now()
          onProgress()
        }
      }
      if (signal.aborted) throw new ImportCancelledError()
    })
    return { rows: progress.rows }
  } catch (err) {
    throw signal.aborted ? new ImportCancelledError() : err
  } finally {
    clearTimeout(endTimer)
    signal.removeEventListener('abort', cancel)
    await file.close()
    await client.end({ timeout: 0 })
  }
}
