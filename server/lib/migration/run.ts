// Runs a data migration (SPEC-data-migration.md). Two connections, one per side, opened for
// the run and always closed. The source is only read, in one REPEATABLE READ READ ONLY
// transaction with pg_dump's settings and ACCESS SHARE locks on the chosen tables; the target
// changes in one transaction, with a savepoint per table (or group of linked existing tables)
// and per foreign key. Rows stream from a source cursor into the import's batched INSERTs,
// the next batch read while the current one inserts.
import postgres from 'postgres'
import { createClient, type ConnectionDetails } from '../db'
import { inBatches, insertSql, tableColumns, type BatchLimits, type Load } from '../import-file'
import type { ImportRow } from '../import/types'
import { listMigrationTables, readSourceCatalog, readTargetCatalog } from './catalog'
import { qualified, quoteIdent, type Statement } from './ddl'
import { planMigration, targetLookups, type MigrationPlan, type MigrationRequest, type TableAction } from './plan'

const DEFAULT_BATCH_LIMITS: BatchLimits = { rows: 1000, bytes: 1_000_000 }
const CURSOR_ROWS = 1000
const PROGRESS_INTERVAL_MS = 500
const CANCEL_GRACE_MS = 1000

const count = (n: number) => n.toLocaleString('en-US')

export class MigrationCancelledError extends Error {
  constructor() {
    super('The migration was cancelled; nothing was changed')
    this.name = 'MigrationCancelledError'
  }
}

// The plan found problems: nothing ran.
export class MigrationPlanError extends Error {
  constructor(readonly problems: string[]) {
    super(problems.join('\n'))
    this.name = 'MigrationPlanError'
  }
}

export interface TableResult {
  schema: string
  name: string
  targetSchema: string
  action: TableAction
  rows: number
  ms: number
  error?: string
  skipReason?: string
}

export interface ForeignKeyResult {
  table: string // the source table, schema.name
  name: string
  references: string // the target table
  made: boolean
  reason?: string
}

export interface MigrationProgress {
  tables: number // how many the run copies
  table: number // the one it is on, from 1
  current: string // its source name, schema.table
  rows: number // its rows so far
  totalRows: number
  results: TableResult[] // each table's, as it finishes
}

export interface MigrationResult {
  tables: TableResult[] // every chosen table, in the order chosen
  foreignKeys: ForeignKeyResult[]
  rows: number
  failed: number
}

export const newProgress = (): MigrationProgress => ({ tables: 0, table: 0, current: '', rows: 0, totalRows: 0, results: [] })

export interface MigrateOptions {
  source: ConnectionDetails
  target: ConnectionDetails
  appUser: string
  request: MigrationRequest
  targetPermissions?: Set<string>
  signal: AbortSignal
  progress: MigrationProgress
  onProgress: () => void // after each table, and at most twice a second while rows copy
  batchLimits?: BatchLimits
}

// Asks for the next item before handing out the current one, so the source fetches its next
// batch while the caller inserts this one: at most two batches are held. Stopping early
// closes the source (a cursor's portal), after the pending batch arrives.
export async function* readAhead<T>(source: AsyncIterator<T>): AsyncGenerator<T> {
  let pending: Promise<IteratorResult<T>> | undefined = Promise.resolve(source.next())
  try {
    for (;;) {
      const result: IteratorResult<T> = await pending
      pending = undefined
      if (result.done) return
      pending = Promise.resolve(source.next())
      pending.catch(() => {})
      yield result.value
    }
  } finally {
    if (pending) {
      const last = await pending.catch(() => ({ done: true as const, value: undefined }))
      if (!last.done) await source.return?.()
    }
  }
}

// Where the session is: two connections reach one database when these are the same, whatever
// their connection ids (two saved servers, or TOML connections, can name one database).
const IDENTITY_SQL = "SELECT current_database() AS database, coalesce(inet_server_port(), 0) AS port, pg_postmaster_start_time()::text AS started"
const sameIdentity = (a: Record<string, unknown>, b: Record<string, unknown>) =>
  a.database === b.database && a.port === b.port && a.started === b.started

// Reading the source failed: the run stops, with or without Continue on error.
class SourceError extends Error {}

// What Continue on error may pass over: Postgres refusing a statement on the target (a
// constraint, a missing object), not a lost connection or a failed read.
const isTargetRefusal = (err: unknown) => !(err instanceof SourceError)
  && (err instanceof postgres.PostgresError || (err instanceof Error && err.cause instanceof postgres.PostgresError))

// Both catalogs, read in the callers' transactions, and the plan.
async function planIn(stx: postgres.TransactionSql, ttx: postgres.TransactionSql, request: MigrationRequest, targetPermissions?: Set<string>): Promise<MigrationPlan> {
  const sourceCatalog = await readSourceCatalog(stx, { schemas: request.schemaMap.map((m) => m.source), tables: request.tables })
  const [sourceIdentity] = await stx.unsafe(IDENTITY_SQL)
  const [targetIdentity] = await ttx.unsafe(IDENTITY_SQL)
  const targetCatalog = await readTargetCatalog(ttx, targetLookups(sourceCatalog, request))
  return planMigration(sourceCatalog, targetCatalog, request, { sameDatabase: sameIdentity(sourceIdentity, targetIdentity), targetPermissions })
}

// The plan alone, for Review: it only reads, on both sides.
export async function previewMigration(options: Pick<MigrateOptions, 'source' | 'target' | 'appUser' | 'request' | 'targetPermissions'>): Promise<MigrationPlan> {
  const source = createClient(options.source, options.appUser)
  const target = createClient(options.target, options.appUser)
  try {
    return await source.begin('isolation level repeatable read read only', (stx) =>
      target.begin('read only', (ttx) => planIn(stx, ttx, options.request, options.targetPermissions)))
  } finally {
    await Promise.all([source.end({ timeout: 0 }), target.end({ timeout: 0 })])
  }
}

function describe(err: unknown): string {
  if (err instanceof postgres.PostgresError) return err.detail ? `${err.message} (${err.detail})` : err.message
  return err instanceof Error ? err.message : String(err)
}

export async function migrate(options: MigrateOptions): Promise<MigrationResult> {
  const { request, signal, progress, onProgress } = options
  const limits = options.batchLimits ?? DEFAULT_BATCH_LIMITS
  const source = createClient(options.source, options.appUser)
  const target = createClient(options.target, options.appUser)

  // Cancel: the run stops before its next batch or statement and rolls back. A target
  // statement still running gets Postgres's cancel request; a second later both connections
  // are closed, which rolls back too.
  let running: { cancel(): void } | undefined
  let endTimer: ReturnType<typeof setTimeout> | undefined
  const cancel = () => {
    running?.cancel()
    endTimer = setTimeout(() => {
      void source.end({ timeout: 0 })
      void target.end({ timeout: 0 })
    }, CANCEL_GRACE_MS)
  }
  signal.addEventListener('abort', cancel, { once: true })
  const checkCancel = () => {
    if (signal.aborted) throw new MigrationCancelledError()
  }
  const run = async (tx: postgres.TransactionSql, sql: string, params: Parameters<postgres.TransactionSql['unsafe']>[1] = []) => {
    checkCancel()
    const query = tx.unsafe(sql, params)
    running = query
    try {
      return await query
    } finally {
      running = undefined
    }
  }
  const execute = async (tx: postgres.TransactionSql, statement: Statement) => {
    if (statement.searchPath !== undefined) await run(tx, `SET LOCAL search_path TO ${quoteIdent(statement.searchPath)}`)
    await run(tx, statement.sql)
  }

  let reported = 0
  const report = (force = false) => {
    if (force || Date.now() - reported >= PROGRESS_INTERVAL_MS) {
      reported = Date.now()
      onProgress()
    }
  }

  try {
    checkCancel()
    const schemas = request.schemaMap.map((m) => m.source)
    const [{ version }] = await source.unsafe("SELECT current_setting('server_version_num')::int AS version")
    // Locks need plain tables; the plan refuses other kinds.
    const kinds = await listMigrationTables(source, schemas)
    const toLock = request.tables.filter((t) => kinds.some((k) => k.schema === t.schema && k.name === t.name && k.kind === 'table'))

    let result: MigrationResult | undefined
    let committed = false
    // The source only reads: once the target has committed, its own COMMIT can't change the outcome.
    await source.begin('isolation level repeatable read read only', async (stx) => {
      // pg_dump's settings, so values print as Postgres reads them back; no timeout ends the
      // session while it waits for the target. Then the locks, before the snapshot.
      for (const setting of ["DateStyle = 'ISO'", "IntervalStyle = 'postgres'", 'extra_float_digits = 3', "bytea_output = 'hex'",
        'idle_in_transaction_session_timeout = 0', ...(version >= 170000 ? ['transaction_timeout = 0'] : [])]) {
        await stx.unsafe(`SET LOCAL ${setting}`)
      }
      if (toLock.length > 0) await stx.unsafe(`LOCK TABLE ${toLock.map((t) => `ONLY ${qualified(t.schema, t.name)}`).join(', ')} IN ACCESS SHARE MODE`)

      await target.begin(async (ttx) => {
        await ttx.unsafe("SET LOCAL DateStyle = 'ISO'")
        await ttx.unsafe("SET LOCAL IntervalStyle = 'postgres'")
        const plan = await planIn(stx, ttx, request, options.targetPermissions)
        if (plan.problems.length > 0) throw new MigrationPlanError(plan.problems)
        result = await runPlan(plan, stx, ttx)
        checkCancel()
      })
      committed = true
    }).catch((err: unknown) => {
      if (!committed) throw err
    })
    return result!
  } catch (err) {
    throw signal.aborted ? new MigrationCancelledError() : err
  } finally {
    clearTimeout(endTimer)
    signal.removeEventListener('abort', cancel)
    await Promise.all([source.end({ timeout: 0 }), target.end({ timeout: 0 })])
  }

  async function runPlan(plan: MigrationPlan, stx: postgres.TransactionSql, ttx: postgres.TransactionSql): Promise<MigrationResult> {
    const label = (i: number) => `${plan.tables[i].schema}.${plan.tables[i].name}`
    const results: TableResult[] = plan.tables.map((t) => ({
      schema: t.schema, name: t.name, targetSchema: t.targetSchema, action: t.action, rows: 0, ms: 0,
      ...(t.skipReason !== undefined && { skipReason: t.skipReason }),
    }))
    const failed = new Set<number>()
    progress.tables = plan.tables.filter((t) => t.action !== 'skip').length
    const started = new Set<number>()
    const start = (i: number) => {
      if (started.has(i)) return
      started.add(i)
      Object.assign(progress, { table: started.size, current: label(i), rows: 0 })
      report(true)
    }

    for (const statement of plan.prelude) await execute(ttx, statement)

    for (const unit of plan.units) {
      checkCancel()
      let current = unit.tables[0]
      const times = new Map<number, number>()
      let since = Date.now()
      const switchTo = (i: number) => {
        times.set(current, (times.get(current) ?? 0) + Date.now() - since)
        since = Date.now()
        current = i
        start(i)
      }
      start(current)
      try {
        await ttx.savepoint(async (sp) => {
          for (const operation of unit.operations) {
            if (operation.kind === 'load') {
              switchTo(operation.table)
              results[operation.table].rows = await load(plan, operation.table, stx, sp)
            } else {
              if (operation.table !== undefined) switchTo(operation.table)
              try {
                await execute(sp, operation.statement)
              } catch (err) {
                if (signal.aborted) throw err
                throw new Error(`${label(current)}: ${describe(err)}`, { cause: err })
              }
            }
          }
        })
        switchTo(current)
      } catch (err) {
        if (signal.aborted || !request.continueOnError || !isTargetRefusal(err)) throw err
        // The savepoint rolled the unit back: a new table is gone, a replaced or dropped one is back.
        switchTo(current)
        for (const i of unit.tables) {
          failed.add(i)
          results[i].rows = 0
          results[i].error = i === current ? (err as Error).message : `Rolled back with ${label(current)}, which failed`
        }
      }
      for (const i of unit.tables) {
        results[i].ms = times.get(i) ?? 0
        progress.results.push(results[i])
      }
      report(true)
    }

    const foreignKeys: ForeignKeyResult[] = plan.foreignKeys.map((fk) => ({
      table: label(fk.table), name: fk.name, references: fk.references, made: fk.made, ...(fk.reason && { reason: fk.reason }),
    }))
    for (const { foreignKey: index, statement } of plan.foreignKeyStatements) {
      checkCancel()
      const fk = plan.foreignKeys[index]
      const failedTable = [fk.table, fk.referencedTable].find((i) => i !== undefined && failed.has(i))
      if (failedTable !== undefined) {
        Object.assign(foreignKeys[index], { made: false, reason: `${label(failedTable)} failed` })
        continue
      }
      try {
        await ttx.savepoint((sp) => execute(sp, statement))
      } catch (err) {
        if (signal.aborted) throw err
        const message = `${label(fk.table)}, foreign key ${fk.name}: ${describe(err)}`
        if (!request.continueOnError || !isTargetRefusal(err)) throw new Error(message, { cause: err })
        Object.assign(foreignKeys[index], { made: false, reason: describe(err) })
      }
    }

    for (const value of plan.sequenceValues) {
      if ((value.createdBy !== undefined && failed.has(value.createdBy)) || value.tables.every((i) => failed.has(i))) continue
      await run(ttx, value.setval.sql, value.setval.params)
    }

    return {
      tables: results,
      foreignKeys,
      rows: results.reduce((sum, r) => sum + r.rows, 0),
      failed: failed.size,
    }
  }

  // Copies one table's rows: a cursor on the source, the import's batches and INSERT on the
  // target, with the target's column types.
  async function load(plan: MigrationPlan, i: number, stx: postgres.TransactionSql, tx: postgres.TransactionSql): Promise<number> {
    const planned = plan.tables[i]
    if (planned.columns.length === 0) return 0
    await run(tx, `SET LOCAL search_path TO ${quoteIdent(planned.targetSchema)}`)
    const catalog = (await tableColumns(tx, planned.targetSchema, planned.name)) ?? []
    const columns: Load[] = planned.columns.map((name, index) => ({ name, type: catalog.find((c) => c.name === name)!.type, fileColumn: index }))
    const overriding = catalog.some((c) => c.identity === 'a' && planned.columns.includes(c.name))
    const sql = insertSql(qualified(planned.targetSchema, planned.name), columns, overriding, undefined)
    const select = `SELECT ${planned.columns.map(quoteIdent).join(', ')} FROM ONLY ${qualified(planned.schema, planned.name)}`

    let rowNumber = 0
    async function* rows(): AsyncGenerator<ImportRow> {
      const cursor = stx.unsafe(select).raw().cursor(CURSOR_ROWS)[Symbol.asyncIterator]()
      try {
        for await (const batch of readAhead(cursor as AsyncIterator<(Buffer | null)[][]>)) {
          for (const row of batch) yield { row: ++rowNumber, values: row.map((value) => (value === null ? null : value.toString('utf8'))) }
        }
      } catch (err) {
        throw new SourceError(`${planned.schema}.${planned.name}, reading the source: ${describe(err)}`, { cause: err })
      }
    }
    let copied = 0
    for await (const batch of inBatches(rows(), limits)) {
      checkCancel()
      try {
        await run(tx, sql, columns.map((_, c) => batch.map((row) => row.values[c])))
      } catch (err) {
        if (signal.aborted) throw err
        throw new Error(`${planned.schema}.${planned.name}, rows ${count(batch[0].row)}–${count(batch[batch.length - 1].row)}: ${describe(err)}`, { cause: err })
      }
      copied += batch.length
      progress.rows = copied
      progress.totalRows += batch.length
      report()
    }
    return copied
  }
}
