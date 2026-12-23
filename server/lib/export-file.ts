// Exports a table, or a single SELECT's rows, to a file on this computer: the desktop app's
// backend only (SPEC-data-export.md). Rows are read in batches through a cursor, in a
// read-only transaction, as the text Postgres sends, and written to <file>.part, which is
// renamed over the file when the export completes.
import { createWriteStream, type WriteStream } from 'node:fs'
import { rename, rm } from 'node:fs/promises'
import { once } from 'node:events'
import path from 'node:path'
import { createClient, type ConnectionDetails } from './db'
import { parseSql } from '../../src/lib/sql/core'
import { createWriter, type ExportFormat, type ExportTarget } from '../../src/lib/export/formats'
import { categoryForOid } from '../../src/lib/export/types'

// ---- The files the desktop app's Save dialog chose

// The main process sends each chosen path with a one-time token; the page only ever has
// the token. A token works once, within 10 minutes. The import's Open dialog uses a second
// registry (SPEC-data-import.md): its preview peeks any number of times, the import takes
// the token, within 30 minutes.
const TOKEN_TTL_MS = 10 * 60_000
export const IMPORT_TOKEN_TTL_MS = 30 * 60_000

export interface ExportFileRegistry {
  add(token: string, filePath: string): void
  peek(token: string): string | undefined
  take(token: string): string | undefined
}

export function createExportFileRegistry(now: () => number = Date.now, ttlMs = TOKEN_TTL_MS): ExportFileRegistry {
  const files = new Map<string, { filePath: string; expires: number }>()
  return {
    add(token, filePath) {
      for (const [key, file] of files) if (file.expires < now()) files.delete(key)
      files.set(token, { filePath, expires: now() + ttlMs })
    },
    peek(token) {
      const file = files.get(token)
      return file && file.expires >= now() ? file.filePath : undefined
    },
    take(token) {
      const file = files.get(token)
      files.delete(token)
      return file && file.expires >= now() ? file.filePath : undefined
    },
  }
}

// Set only when the server runs as the desktop backend; without it, exports are refused.
let registry: ExportFileRegistry | undefined

export function setExportFileRegistry(value: ExportFileRegistry | undefined): void {
  registry = value
}

export function getExportFileRegistry(): ExportFileRegistry | undefined {
  return registry
}

// The files the import's Open dialog chose; set only in the desktop backend too.
let importRegistry: ExportFileRegistry | undefined

export function setImportFileRegistry(value: ExportFileRegistry | undefined): void {
  importRegistry = value
}

export function getImportFileRegistry(): ExportFileRegistry | undefined {
  return importRegistry
}

// The files Run SQL File's Open dialog chose (SPEC-sql-files.md): 30 minutes, the run takes the
// token. Set only in the desktop backend too.
let sqlFileRegistry: ExportFileRegistry | undefined

export function setSqlFileRegistry(value: ExportFileRegistry | undefined): void {
  sqlFileRegistry = value
}

export function getSqlFileRegistry(): ExportFileRegistry | undefined {
  return sqlFileRegistry
}

// ---- The export

export type ExportSource =
  | { kind: 'table'; schema: string; table: string }
  | { kind: 'query'; sql: string; searchPath: string }

export const EXPORT_FILE_FORMATS: readonly ExportFormat[] = ['csv', 'tsv', 'json', 'markdown', 'xlsx', 'sql']

const BATCH_ROWS = 1000
const PROGRESS_INTERVAL_MS = 500
const CANCEL_GRACE_MS = 1000

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`

export class ExportCancelledError extends Error {
  constructor() {
    super('The export was cancelled')
    this.name = 'ExportCancelledError'
  }
}

// A query export runs the SQL again, so it must be exactly one SELECT. (The read-only
// transaction also stops a SELECT that would write, such as a data-modifying WITH.)
export async function isSingleSelect(sql: string): Promise<boolean> {
  try {
    const parsed = await parseSql(sql)
    return parsed.statements.length === 1 && parsed.statements[0].kind === 'select'
  } catch {
    return false
  }
}

export function sourceSql(source: ExportSource): string {
  return source.kind === 'table' ? `SELECT * FROM ${quoteIdent(source.schema)}.${quoteIdent(source.table)}` : source.sql
}

export interface ExportOptions {
  details: ConnectionDetails
  appUser: string
  source: ExportSource
  format: ExportFormat
  filePath: string
  signal: AbortSignal
  // Updated with every row; onProgress is called at most twice a second.
  progress: { rows: number }
  onProgress: () => void
  excelRowLimit?: number
}

export async function exportToFile(options: ExportOptions): Promise<{ rows: number; cellsCut: number }> {
  const { details, appUser, source, format, filePath, signal, progress, onProgress } = options
  const partPath = `${filePath}.part`
  const target: ExportTarget | undefined = source.kind === 'table' ? { schema: source.schema, table: source.table } : undefined
  const client = createClient(details, appUser)
  let stream: WriteStream | undefined
  let cellsCut = 0

  const write = async (chunk: Uint8Array) => {
    if (chunk.length > 0 && !stream!.write(chunk)) await once(stream!, 'drain')
  }

  // Cancel stops the export at its next batch, inside the transaction, so it rolls back. A
  // query still working on its first batch gets a second, then its connection is ended.
  let endTimer: ReturnType<typeof setTimeout> | undefined
  const cancel = () => { endTimer = setTimeout(() => void client.end({ timeout: 0 }), CANCEL_GRACE_MS) }
  signal.addEventListener('abort', cancel, { once: true })

  try {
    if (signal.aborted) throw new ExportCancelledError()
    stream = createWriteStream(partPath)
    await once(stream, 'open')
    await client.begin('read only', async (tx) => {
      if (source.kind === 'query' && source.searchPath.trim()) {
        const schemas = source.searchPath.split(',').map((schema) => quoteIdent(schema.trim()))
        await tx.unsafe(`SET LOCAL search_path TO ${schemas.join(', ')}`)
      }
      if (source.kind === 'table') {
        const [found] = await tx.unsafe(
          'SELECT c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2',
          [source.schema, source.table])
        if (!found || !['r', 'p'].includes(found.relkind as string)) throw new Error(`There is no table ${source.schema}.${source.table}`)
      }
      const sql = sourceSql(source)
      const { columns } = await tx.unsafe(sql).describe()
      const writer = createWriter(format, columns.map((column) => ({ name: column.name, category: categoryForOid(column.type) })), target, {
        excelRowLimit: options.excelRowLimit,
        quoteEmptyText: true,
      })
      await write(writer.begin())
      let reported = Date.now()
      for await (const batch of tx.unsafe(sql).raw().cursor(BATCH_ROWS)) {
        if (signal.aborted) throw new ExportCancelledError()
        for (const row of batch) {
          await write(writer.row(row.map((value) => (value === null ? null : value.toString('utf8')))))
          progress.rows++
        }
        if (Date.now() - reported >= PROGRESS_INTERVAL_MS) {
          reported = Date.now()
          onProgress()
        }
      }
      if (signal.aborted) throw new ExportCancelledError()
      await write(writer.end())
      cellsCut = writer.cellsCut ?? 0
    })
    stream.end()
    await once(stream, 'close')
    try {
      await rename(partPath, filePath)
    } catch (err) {
      throw new Error(`Couldn't write ${path.basename(filePath)} (${err instanceof Error ? err.message : err}). If another program has it open, close it and export again.`)
    }
    return { rows: progress.rows, cellsCut }
  } catch (err) {
    if (stream && !stream.closed) {
      stream.destroy()
      await once(stream, 'close').catch(() => {})
    }
    await rm(partPath, { force: true })
    throw signal.aborted ? new ExportCancelledError() : err
  } finally {
    clearTimeout(endTimer)
    signal.removeEventListener('abort', cancel)
    await client.end({ timeout: 0 })
  }
}
