// Runs a SQL file against a database: the desktop app's backend only (SPEC-sql-files.md). The
// file is read as it streams and split by the lexer; every statement goes through the parser's
// permission check, then runs alone on one session, so the file's SET, BEGIN and COMMIT act as
// they do in psql. COPY … FROM stdin data is loaded with the import's batched INSERT, never as
// COPY. In one transaction it is all or nothing; each statement on its own, the run stops at
// the first error or continues past errors. A SET of a setting the server doesn't have (pg_dump
// 17+ writes SET transaction_timeout even for an older server) is skipped and reported.
import { createReadStream } from 'node:fs'
import postgres from 'postgres'
import { createClient, type ConnectionDetails } from '../db'
import type { Permission } from '../config'
import { detectRequiredPermissions, type SqlAnalysis } from '../sql-permissions'
import { findBadRow, inBatches, insertSql, tableColumns, type BatchLimits, type Load } from '../import-file'
import { ImportFileError, type ImportRow } from '../import/types'
import { parseSql, type Statement } from '../../../src/lib/sql/core'
import { MAX_ITEM_LENGTH, SqlFileError, SqlLexer, type SqlFileItem } from './lexer'
import { decodeCopyLine } from './copy-text'

export type RunMode = 'transaction' | 'statements'
export const RUN_MODES: readonly RunMode[] = ['transaction', 'statements']

export interface RunProgress {
  statements: number // ran without an error
  failed: number
  bytesRead: number
  line: number // the statement's, or the COPY row's
}

export interface RunError {
  line: number
  message: string // starting with its line
}

export interface RunSkipped {
  line: number
  setting: string // as the parser gives it: lower case unless the file quotes it
}

export interface RunResult {
  statements: number
  failed: number
  errors: RunError[] // the first maxErrors
  skipped: RunSkipped[] // SETs of settings the server doesn't have, the first maxErrors
  outcome: 'completed' | 'failed' // failed: the run stopped at an error
}

export interface RunSqlFileOptions {
  details: ConnectionDetails
  appUser: string
  filePath: string
  mode: RunMode
  continueOnError: boolean // each statement on its own only
  searchPath: string // the editor's: the selected schema, then public
  signal: AbortSignal
  // Updated as the run goes; onProgress is called after the first statement, then at most twice a second.
  progress: RunProgress
  onProgress: () => void
  // Throws to stop the run before the statement on that line runs.
  checkPermissions: (permissions: Set<Permission>, line: number) => void
  batchLimits?: BatchLimits
  maxStatementLength?: number // characters of a statement or line
  maxErrors?: number
}

export class RunCancelledError extends Error {
  constructor() {
    super('The run was cancelled')
    this.name = 'RunCancelledError'
  }
}

const READ_BYTES = 1024 * 1024
const DEFAULT_BATCH_LIMITS: BatchLimits = { rows: 1000, bytes: 1_000_000 }
const MAX_ERRORS = 1000
const PROGRESS_INTERVAL_MS = 500
const CANCEL_GRACE_MS = 1000
const UNDEFINED_OBJECT = '42704' // SHOW's error for a setting the server doesn't have

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`
const at = (line: number, message: string) => `Line ${line.toLocaleString('en-US')}: ${message}`

// ---- Reading the file

interface FileReader {
  lexer: SqlLexer
  next(): Promise<SqlFileItem | null>
  close(): void
}

// The file, decoded as UTF-8 as it streams (a byte-order mark dropped), into the lexer.
function readFile(filePath: string, lexer: SqlLexer, progress: RunProgress): FileReader {
  const stream = createReadStream(filePath, { highWaterMark: READ_BYTES })
  const chunks = stream[Symbol.asyncIterator]() as AsyncIterator<Buffer>
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let ended = false
  const decode = (chunk?: Buffer) => {
    try {
      return chunk ? decoder.decode(chunk, { stream: true }) : decoder.decode()
    } catch {
      throw new SqlFileError(badByteLine(lexer, chunk), "this file isn't UTF-8 text")
    }
  }
  return {
    lexer,
    async next() {
      for (;;) {
        const item = lexer.next()
        if (item || ended) return item
        const { value, done } = await chunks.next()
        if (done) {
          lexer.push(decode())
          lexer.end()
          ended = true
        } else {
          progress.bytesRead += value.length
          lexer.push(decode(value))
        }
      }
    },
    close: () => stream.destroy(),
  }
}

// The line of a chunk's first byte that isn't UTF-8; the lexer has had every line before it.
function badByteLine(lexer: SqlLexer, chunk: Buffer | undefined): number {
  const line = lexer.nextLine()
  if (!chunk) return line // the file ends inside a character
  let start = 0 // past the end of a character the last chunk began
  while (start < 3 && start < chunk.length && (chunk[start] & 0xc0) === 0x80) start++
  // The longest start of the chunk that decodes, perhaps ending inside a character
  let good = start
  let bad = chunk.length + 1
  while (bad - good > 1) {
    const middle = (good + bad) >> 1
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(chunk.subarray(start, middle), { stream: true })
      good = middle
    } catch {
      bad = middle
    }
  }
  if (good === chunk.length) return line // the character the last chunk began
  let newlines = 0
  for (let i = chunk.indexOf(10); i >= 0 && i < good; i = chunk.indexOf(10, i + 1)) newlines++
  return line + newlines
}

// ---- What the parser says about a statement

interface CopyStmt {
  relation?: { schemaname?: string; relname: string }
  attlist?: { String: { sval: string } }[]
  is_from?: boolean
  filename?: string
  options?: { DefElem: { defname: string; arg?: { String?: { sval: string } } } }[]
  whereClause?: unknown
}

async function rawStatement<T>(text: string): Promise<T> {
  return (await parseSql(text)).raw.stmts[0].stmt as T
}

const NOT_IN_TRANSACTION: Partial<Record<Statement['kind'], string>> = {
  create_db: 'CREATE DATABASE',
  drop_db: 'DROP DATABASE',
  create_tablespace: 'CREATE TABLESPACE',
  drop_tablespace: 'DROP TABLESPACE',
  alter_system: 'ALTER SYSTEM',
  cluster: 'CLUSTER',
  reindex: 'REINDEX',
  create_index: 'CREATE INDEX CONCURRENTLY',
  drop: 'DROP INDEX CONCURRENTLY',
}

// What to call a statement that can't run inside a transaction
async function unsafeName(text: string, kind: Statement['kind'] | undefined): Promise<string> {
  if (kind === 'vacuum') return (await rawStatement<{ VacuumStmt: { is_vacuumcmd?: boolean } }>(text)).VacuumStmt.is_vacuumcmd ? 'VACUUM' : 'ANALYZE'
  if (kind === 'transaction') return (await rawStatement<{ TransactionStmt: { kind: string } }>(text)).TransactionStmt.kind.slice('TRANS_STMT_'.length).replaceAll('_', ' ')
  return (kind && NOT_IN_TRANSACTION[kind]) ?? 'This statement'
}

// Whether the file's own transaction is open after a transaction statement
async function transactionOpenAfter(text: string, open: boolean): Promise<boolean> {
  const { kind, chain } = (await rawStatement<{ TransactionStmt: { kind: string; chain?: boolean } }>(text)).TransactionStmt
  if (kind === 'TRANS_STMT_BEGIN' || kind === 'TRANS_STMT_START') return true
  if (kind === 'TRANS_STMT_COMMIT' || kind === 'TRANS_STMT_ROLLBACK') return chain === true
  if (kind === 'TRANS_STMT_PREPARE') return false
  return open
}

// The setting a SET names: SET name = value, TO DEFAULT, LOCAL or SESSION. SET ROLE, SET TIME
// ZONE and the like come through as theirs (role, timezone…); SET TRANSACTION and SET SESSION
// CHARACTERISTICS (VAR_SET_MULTI) and RESET don't.
async function setSetting(text: string): Promise<string | undefined> {
  const set = (await rawStatement<{ VariableSetStmt?: { kind: string; name?: string } }>(text)).VariableSetStmt
  return set?.kind === 'VAR_SET_VALUE' || set?.kind === 'VAR_SET_DEFAULT' ? set.name : undefined
}

// The line of an error: the statement's, moved down to Postgres's position in it
function errorLine(text: string, line: number, position: string | undefined): number {
  const characters = Number(position)
  if (!characters) return line
  let seen = 0
  for (const character of text) {
    if (++seen >= characters) break
    if (character === '\n') line++
  }
  return line
}

// ---- The run

export async function runSqlFile(options: RunSqlFileOptions): Promise<RunResult> {
  const { details, appUser, mode, continueOnError, signal, progress, onProgress, checkPermissions } = options
  const limits = options.batchLimits ?? DEFAULT_BATCH_LIMITS
  const maxErrors = options.maxErrors ?? MAX_ERRORS
  if (signal.aborted) throw new RunCancelledError()

  const reader = readFile(options.filePath, new SqlLexer(options.maxStatementLength ?? MAX_ITEM_LENGTH), progress)
  const client = createClient(details, appUser, { session: true })
  const errors: RunError[] = []
  const skipped: RunSkipped[] = []
  const goOnAfterErrors = mode === 'statements' && continueOnError
  let fileTransaction = false // each statement on its own: the file's BEGIN is open
  let pid = 0
  let running = 0
  let reported = 0

  const exec = async (text: string, parameters?: postgres.ParameterOrJSON<never>[]) => {
    running++
    try {
      return await client.unsafe(text, parameters)
    } finally {
      running--
    }
  }
  const report = () => {
    if (Date.now() - reported < PROGRESS_INTERVAL_MS) return
    reported = Date.now()
    onProgress()
  }
  const record = (line: number, message: string) => {
    progress.failed++
    if (errors.length < maxErrors) errors.push({ line, message })
  }

  // Cancel stops the run between statements and between COPY batches. A statement that is
  // running is cancelled; a second later the session is closed, which rolls back what is open.
  let endTimer: ReturnType<typeof setTimeout> | undefined
  const cancel = () => {
    if (running > 0 && pid) void cancelBackend(details, appUser, pid)
    endTimer = setTimeout(() => void client.end({ timeout: 0 }), CANCEL_GRACE_MS)
  }
  signal.addEventListener('abort', cancel, { once: true })

  // Runs fn under a savepoint of the session, as postgres.js's tx.savepoint does.
  const savepoint = async <T>(fn: () => Promise<T>): Promise<T> => {
    await exec('SAVEPOINT pgconsole_batch')
    try {
      const result = await fn()
      await exec('RELEASE SAVEPOINT pgconsole_batch')
      return result
    } catch (err) {
      if (err instanceof postgres.PostgresError && !signal.aborted) await exec('ROLLBACK TO SAVEPOINT pgconsole_batch; RELEASE SAVEPOINT pgconsole_batch')
      throw err
    }
  }

  // Whether the server has a setting, asked once per name (Postgres ignores their case). SHOW
  // fails with undefined_object for one it doesn't have and, unlike a SELECT, takes no snapshot,
  // so a SET TRANSACTION after it still works; in a transaction it runs under a savepoint. Any
  // other error (a setting this role may not read, an aborted transaction) counts as having it:
  // the SET then runs as written.
  const settings = new Map<string, boolean>()
  const hasSetting = async (name: string): Promise<boolean> => {
    const key = name.toLowerCase()
    if (!settings.has(key)) {
      const show = () => exec(`SHOW ${quoteIdent(name)}`)
      try {
        await (mode === 'transaction' || fileTransaction ? savepoint(show) : show())
        settings.set(key, true)
      } catch (err) {
        if (signal.aborted || !(err instanceof postgres.PostgresError)) throw err
        if (err.code !== UNDEFINED_OBJECT) return true
        settings.set(key, false)
      }
    }
    return settings.get(key)!
  }

  const runPsql = (item: Extract<SqlFileItem, { kind: 'psql' }>): boolean => {
    // They guard psql's own commands, and this runner runs none.
    if (item.command === 'restrict' || item.command === 'unrestrict') return true
    const where = item.command === 'connect' || item.command === 'c' ? " on the database it's for," : ''
    record(item.line, at(item.line, `\\${item.command} isn't supported. Run the file${where} without its \\${item.command} lines.`))
    return false
  }

  // COPY … FROM stdin: its data lines become batches of INSERT; all or nothing (open question 3).
  const runCopy = async (item: Extract<SqlFileItem, { kind: 'statement' }>, copy: CopyStmt): Promise<boolean> => {
    if (!copy.is_from) {
      record(item.line, at(item.line, "COPY … TO STDOUT isn't supported in a SQL file."))
      return false
    }
    reader.lexer.startCopyData()
    const textFormat = (option: NonNullable<CopyStmt['options']>[number]) =>
      option.DefElem.defname === 'format' && option.DefElem.arg?.String?.sval === 'text'
    if (copy.whereClause || copy.options?.some((option) => !textFormat(option))) {
      record(item.line, at(item.line, 'COPY … FROM stdin is supported only in text format without options, as pg_dump writes it.'))
      return false
    }
    // Each statement on its own, the rows load in a transaction of their own, or under a
    // savepoint when the file's BEGIN is open. In one transaction, the run's is enough.
    const [begin, end, undo] = mode === 'transaction' ? [] : fileTransaction
      ? ['SAVEPOINT pgconsole_copy', 'RELEASE SAVEPOINT pgconsole_copy', 'ROLLBACK TO SAVEPOINT pgconsole_copy; RELEASE SAVEPOINT pgconsole_copy']
      : ['BEGIN', 'COMMIT', 'ROLLBACK']
    let begun = false
    let ended = false // the data's \. was read
    let columns = 0
    async function* rows(): AsyncGenerator<ImportRow> {
      for (;;) {
        const line = await reader.next()
        if (line?.kind !== 'copyLine') {
          ended = true
          return
        }
        progress.line = line.line
        yield decodeCopyLine(line.text, line.line, columns)
      }
    }
    try {
      if (begin) await exec(begin)
      begun = true
      const { table, load, overriding } = await copyTarget(item.line, copy)
      columns = load.length
      const sql = insertSql(table, load, overriding, undefined)
      for await (const batch of inBatches(rows(), limits)) {
        if (signal.aborted) throw new RunCancelledError()
        try {
          await savepoint(() => exec(sql, load.map((_, i) => batch.map((row) => row.values[i]))))
        } catch (err) {
          if (signal.aborted || !(err instanceof postgres.PostgresError)) throw err
          throw await findBadRow({ savepoint: (fn) => savepoint(() => fn(client)) }, sql, load, batch, err, false, 'Line')
        }
        progress.line = batch[batch.length - 1].row
        report()
      }
      if (end) await exec(end)
      progress.statements++
      report()
      return true
    } catch (err) {
      if (signal.aborted || !(err instanceof postgres.PostgresError || err instanceof ImportFileError)) throw err
      if (undo && begun) await exec(undo)
      record(err instanceof ImportFileError && err.row ? err.row : item.line, err instanceof ImportFileError ? err.message : at(item.line, err.message))
      report()
      if (!goOnAfterErrors) return false
      while (!ended) ended = (await reader.next())?.kind !== 'copyLine'
      return true
    }
  }

  // The table and columns a COPY loads: the listed ones, or every column but generated ones.
  const copyTarget = async (line: number, copy: CopyStmt) => {
    const { schemaname, relname } = copy.relation!
    const name = schemaname ? `${quoteIdent(schemaname)}.${quoteIdent(relname)}` : quoteIdent(relname)
    const [found] = await exec(
      'SELECT n.nspname AS schema, c.relname AS table FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = $1::regclass', [name])
    const columns = await tableColumns(client, found.schema as string, found.table as string)
    if (!columns) throw new ImportFileError(at(line, `${name} isn't a table, so COPY can't load it`), line)
    const names = copy.attlist?.map((column) => column.String.sval) ?? columns.filter((column) => !column.generated).map((column) => column.name)
    let overriding = false
    const load: Load[] = names.map((columnName, i) => {
      const column = columns.find((c) => c.name === columnName)
      if (!column) throw new ImportFileError(at(line, `column "${columnName}" of relation "${relname}" does not exist`), line)
      if (column.generated) throw new ImportFileError(at(line, `column "${columnName}" is a generated column, which COPY can't load`), line)
      if (column.identity === 'a') overriding = true // COPY keeps the file's values
      return { name: columnName, type: column.type, fileColumn: i }
    })
    return { table: `${quoteIdent(found.schema as string)}.${quoteIdent(found.table as string)}`, load, overriding }
  }

  const runStatement = async (item: Extract<SqlFileItem, { kind: 'statement' }>): Promise<boolean> => {
    progress.line = item.line
    let analysis: SqlAnalysis | undefined
    try {
      analysis = await detectRequiredPermissions(item.text)
    } catch {
      // The parser can't read it: it needs admin, and Postgres has the last word (open question 2).
    }
    checkPermissions(analysis?.permissions ?? new Set<Permission>(['admin']), item.line)
    const kind = analysis?.statementCount === 1 ? analysis.kinds[0] : undefined
    if (kind === 'copy') {
      const copy = (await rawStatement<{ CopyStmt: CopyStmt }>(item.text)).CopyStmt
      if (copy.filename === undefined) return runCopy(item, copy) // stdin or stdout; a server file runs as it is
    }
    if (kind === 'set') {
      const setting = await setSetting(item.text)
      // A name with a dot is a custom setting, which the server always takes.
      if (setting && !setting.includes('.') && !(await hasSetting(setting))) {
        if (skipped.length < maxErrors) skipped.push({ line: item.line, setting })
        return true
      }
    }
    if (mode === 'transaction' && analysis && !analysis.transactionSafe) {
      record(item.line, at(item.line, `${await unsafeName(item.text, kind)} can't run inside a transaction. Choose 'Each statement on its own'.`))
      return false
    }
    // A COMMIT that fails still ends the transaction, so the state follows the statement either way.
    const openAfter = kind === 'transaction' ? await transactionOpenAfter(item.text, fileTransaction) : fileTransaction
    try {
      await exec(item.text)
      progress.statements++
      report()
      return true
    } catch (err) {
      if (signal.aborted || !(err instanceof postgres.PostgresError)) throw err
      const line = errorLine(item.text, item.line, err.position)
      record(line, at(line, err.message))
      report()
      return goOnAfterErrors
    } finally {
      fileTransaction = openAfter
    }
  }

  // Every item in turn, until the end of the file (true) or a stop (false)
  const runItems = async (): Promise<boolean> => {
    try {
      for (;;) {
        if (signal.aborted) throw new RunCancelledError()
        const item = await reader.next()
        if (!item) return true
        if (item.kind === 'psql' && !runPsql(item)) return false
        if (item.kind === 'statement' && !(await runStatement(item))) return false
      }
    } catch (err) {
      if (!(err instanceof SqlFileError)) throw err
      record(err.line, err.message)
      return false
    }
  }

  try {
    pid = Number((await exec('SELECT pg_backend_pid() AS pid'))[0].pid)
    if (options.searchPath.trim()) {
      const schemas = options.searchPath.split(',').map((schema) => quoteIdent(schema.trim()))
      await exec(`SET search_path TO ${schemas.join(', ')}`)
    }
    if (mode === 'transaction') await exec('BEGIN')
    let completed = await runItems()
    if (signal.aborted) throw new RunCancelledError()
    if (mode === 'transaction') {
      if (!completed) await exec('ROLLBACK')
      else {
        try {
          await exec('COMMIT')
        } catch (err) {
          if (signal.aborted || !(err instanceof postgres.PostgresError)) throw err
          record(progress.line, at(progress.line, err.message))
          completed = false
        }
      }
    } else if (fileTransaction) {
      await exec('ROLLBACK') // the file left its transaction open: rolled back, as when psql ends
    }
    return { statements: progress.statements, failed: progress.failed, errors, skipped, outcome: completed ? 'completed' : 'failed' }
  } catch (err) {
    // What is open is rolled back. Closing the session would do it too, but not on PGlite, whose
    // one session the next client gets.
    await exec('ROLLBACK').catch(() => {})
    throw signal.aborted ? new RunCancelledError() : err
  } finally {
    clearTimeout(endTimer)
    signal.removeEventListener('abort', cancel)
    reader.close()
    await client.end({ timeout: 0 })
  }
}

// Cancels the statement the run's session is running, from a second session.
async function cancelBackend(details: ConnectionDetails, appUser: string, pid: number): Promise<void> {
  const other = createClient(details, appUser)
  try {
    await other`SELECT pg_cancel_backend(${pid})`
  } catch {
    // The run's session is closed a second later anyway.
  } finally {
    await other.end({ timeout: 0 })
  }
}
