import { getAuditRetentionDays } from './config'

// Audit logging - emits JSON lines to stdout and keeps recent entries in memory
interface BaseEvent {
  type: 'audit'
  ts: string
  actor: string
}

interface AuthLoginEvent extends BaseEvent {
  action: 'auth.login'
  provider: string
  ip: string
  success: boolean
  source: 'web'
  error?: string
}

interface AuthLogoutEvent extends BaseEvent {
  action: 'auth.logout'
  source: 'web'
}

interface SQLExecuteEvent extends BaseEvent {
  action: 'sql.execute'
  connection: string
  database: string
  sql: string
  success: boolean
  duration_ms: number
  row_count?: number
  error?: string
  /** Origin channel of the query: web app or MCP server */
  source: 'web' | 'mcp'
  /** MCP tool name (only when source is 'mcp') */
  tool?: string
  /** Agent id that ran the query, when source is 'mcp' (present for both pure and delegated agents) */
  agent?: string
}

interface DataExportEvent extends BaseEvent {
  action: 'data.export'
  connection: string
  database: string
  sql: string
  row_count: number
  format: string
  source: 'web'
}

interface DataImportEvent extends BaseEvent {
  action: 'data.import'
  connection: string
  database: string
  table: string // schema.table
  mode: 'append' | 'replace' | 'upsert' | 'create'
  format: string
  file: string // the file's name
  row_count: number
  outcome: 'completed' | 'failed' | 'cancelled'
  success: boolean
  error?: string
  source: 'web'
}

// One per run of a SQL file, not one per statement (SPEC-sql-files.md, decision 6)
interface SqlFileEvent extends BaseEvent {
  action: 'sql.file'
  connection: string
  database: string
  file: string // the file's name
  mode: 'transaction' | 'statements'
  statements: number // run without an error
  failed: number
  outcome: 'completed' | 'failed' | 'cancelled'
  success: boolean // completed, with no statement failed
  error?: string
  source: 'web'
}

interface DataDumpEvent extends BaseEvent {
  action: 'data.dump'
  connection: string
  database: string
  scope: 'database' | 'schema' | 'table'
  object: string // the database, the schema, or schema.table
  content: 'structure_and_data' | 'structure' | 'data'
  file: string // the file's name
  size: number // bytes written: 0 unless completed
  outcome: 'completed' | 'failed' | 'cancelled'
  success: boolean
  error?: string
  source: 'web'
}

// A data migration (SPEC-data-migration.md): one event on each of its two connections.
export interface MigratedTable {
  table: string // the source table, schema.table
  target: string // schema.table in the target
  action: 'create' | 'append' | 'replace' | 'recreate' | 'skip'
  rows: number
  outcome: 'completed' | 'failed' | 'skipped' | 'rolled back'
  error?: string
}

interface DataMigrateEvent extends BaseEvent {
  action: 'data.migrate'
  connection: string
  database: string
  role: 'source' | 'target' // which side of the migration this connection was
  other_connection: string
  other_database: string
  tables: MigratedTable[]
  row_count: number
  outcome: 'completed' | 'failed' | 'cancelled'
  success: boolean
  error?: string
  source: 'web'
}

export type AuditEvent = AuthLoginEvent | AuthLogoutEvent | SQLExecuteEvent | DataExportEvent | DataImportEvent | DataDumpEvent | SqlFileEvent
  | DataMigrateEvent

const auditEvents: AuditEvent[] = []

function pruneRetainedEvents(mode: 'prefix' | 'all'): void {
  const retentionDays = getAuditRetentionDays()
  if (retentionDays === undefined) return

  const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000
  if (mode === 'prefix') {
    let removeCount = 0
    for (const event of auditEvents) {
      if (Date.parse(event.ts) >= cutoff) break
      removeCount++
    }
    if (removeCount > 0) {
      auditEvents.splice(0, removeCount)
    }
  } else {
    let writeIndex = 0
    for (const event of auditEvents) {
      if (Date.parse(event.ts) >= cutoff) {
        auditEvents[writeIndex] = event
        writeIndex++
      }
    }
    if (writeIndex < auditEvents.length) {
      auditEvents.splice(writeIndex)
    }
  }
}

function emit(event: AuditEvent): void {
  auditEvents.push(event)
  pruneRetainedEvents('prefix')
  console.log(JSON.stringify(event))
}

function now(): string {
  return new Date().toISOString()
}

export function auditLogin(actor: string, provider: string, ip: string, success: boolean, error?: string): void {
  const event: AuthLoginEvent = {
    type: 'audit',
    ts: now(),
    action: 'auth.login',
    actor,
    provider,
    ip,
    success,
    source: 'web',
  }
  if (error) event.error = error
  emit(event)
}

export function auditLogout(actor: string): void {
  emit({
    type: 'audit',
    ts: now(),
    action: 'auth.logout',
    actor,
    source: 'web',
  })
}

export function auditSQL(
  actor: string,
  connection: string,
  database: string,
  sql: string,
  success: boolean,
  duration_ms: number,
  row_count?: number,
  error?: string,
  // Set when the query came from the MCP server, to tag origin, tool, and agent.
  opts?: { source: 'mcp'; tool: string; agent: string }
): void {
  const event: SQLExecuteEvent = {
    type: 'audit',
    ts: now(),
    action: 'sql.execute',
    actor,
    connection,
    database,
    sql,
    success,
    duration_ms,
    source: opts?.source ?? 'web',
  }
  if (row_count !== undefined) event.row_count = row_count
  if (error) event.error = error
  if (opts) {
    event.tool = opts.tool
    event.agent = opts.agent
  }
  emit(event)
}

export function auditExport(
  actor: string,
  connection: string,
  database: string,
  sql: string,
  row_count: number,
  format: string
): void {
  emit({
    type: 'audit',
    ts: now(),
    action: 'data.export',
    actor,
    connection,
    database,
    sql,
    row_count,
    format,
    source: 'web',
  })
}

export function auditImport(
  actor: string,
  connection: string,
  database: string,
  details: Pick<DataImportEvent, 'table' | 'mode' | 'format' | 'file' | 'row_count' | 'outcome' | 'error'>
): void {
  emit({
    type: 'audit',
    ts: now(),
    action: 'data.import',
    actor,
    connection,
    database,
    ...details,
    success: details.outcome === 'completed',
    source: 'web',
  })
}

export function listAuditEvents(connectionId: string, limit: number): AuditEvent[] {
  pruneRetainedEvents('all')
  const entries: AuditEvent[] = []
  for (let i = auditEvents.length - 1; i >= 0 && entries.length < limit; i--) {
    const event = auditEvents[i]
    if ('connection' in event && event.connection === connectionId) {
      entries.push(event)
    }
  }
  return entries
}

// System-level audit events — instance-wide auth events not scoped to a connection,
// surfaced in the instance-owner-only "System" tab. Newest first, bounded by limit.
// Match by explicit action (not the absence of a `connection` field) so a future
// connection-less event can't silently leak into the System tab.
export function listSystemAuditEvents(limit: number): AuditEvent[] {
  pruneRetainedEvents('all')
  const entries: AuditEvent[] = []
  for (let i = auditEvents.length - 1; i >= 0 && entries.length < limit; i--) {
    const event = auditEvents[i]
    if (event.action === 'auth.login' || event.action === 'auth.logout') {
      entries.push(event)
    }
  }
  return entries
}

export function clearAuditEventsForTest(): void {
  auditEvents.length = 0
}

export function auditDump(
  actor: string,
  connection: string,
  database: string,
  details: Pick<DataDumpEvent, 'scope' | 'object' | 'content' | 'file' | 'size' | 'outcome' | 'error'>
): void {
  emit({
    type: 'audit',
    ts: now(),
    action: 'data.dump',
    actor,
    connection,
    database,
    ...details,
    success: details.outcome === 'completed',
    source: 'web',
  })
}

export function auditSqlFile(
  actor: string,
  connection: string,
  database: string,
  details: Pick<SqlFileEvent, 'file' | 'mode' | 'statements' | 'failed' | 'outcome' | 'error'>
): void {
  emit({
    type: 'audit',
    ts: now(),
    action: 'sql.file',
    actor,
    connection,
    database,
    ...details,
    success: details.outcome === 'completed' && details.failed === 0,
    source: 'web',
  })
}

// One data.migrate event on the source connection and one on the target.
export function auditMigration(
  actor: string,
  sides: { source: { connection: string; database: string }; target: { connection: string; database: string } },
  details: Pick<DataMigrateEvent, 'tables' | 'row_count' | 'outcome' | 'error'>
): void {
  for (const role of ['source', 'target'] as const) {
    const other = role === 'source' ? sides.target : sides.source
    emit({
      type: 'audit',
      ts: now(),
      action: 'data.migrate',
      actor,
      connection: sides[role].connection,
      database: sides[role].database,
      role,
      other_connection: other.connection,
      other_database: other.database,
      ...details,
      success: details.outcome === 'completed',
      source: 'web',
    })
  }
}
