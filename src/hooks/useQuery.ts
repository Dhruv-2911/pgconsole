import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { queryClient, connectionClient, aiClient } from '../lib/connect-client';
import { AUDIT_LOG_FETCH_LIMIT, LIVE_QUERY_REFETCH_INTERVAL_MS, RESULT_PAGE_ROWS } from '../lib/constants';
import type { ColumnMetadata } from '../components/sql-editor/hooks/useEditorTabs';
import type { Connection } from '../gen/connection_pb';
import type { ExecuteSQLResponse } from '../gen/query_pb';

// Query keys
export const queryKeys = {
  all: ['query'] as const,
  schemas: (connectionId: string) => [...queryKeys.all, 'schemas', connectionId] as const,
  tables: (connectionId: string, schema: string) => [...queryKeys.all, 'tables', connectionId, schema] as const,
  columns: (connectionId: string, schema: string, table: string) => [...queryKeys.all, 'columns', connectionId, schema, table] as const,
  tableInfo: (connectionId: string, schema: string, table: string) => [...queryKeys.all, 'tableInfo', connectionId, schema, table] as const,
  indexes: (connectionId: string, schema: string, table: string) => [...queryKeys.all, 'indexes', connectionId, schema, table] as const,
  constraints: (connectionId: string, schema: string, table: string) => [...queryKeys.all, 'constraints', connectionId, schema, table] as const,
  triggers: (connectionId: string, schema: string, table: string) => [...queryKeys.all, 'triggers', connectionId, schema, table] as const,
  policies: (connectionId: string, schema: string, table: string) => [...queryKeys.all, 'policies', connectionId, schema, table] as const,
  grants: (connectionId: string, schema: string, table: string) => [...queryKeys.all, 'grants', connectionId, schema, table] as const,
  materializedViews: (connectionId: string, schema: string) => [...queryKeys.all, 'materializedViews', connectionId, schema] as const,
  functions: (connectionId: string, schema: string) => [...queryKeys.all, 'functions', connectionId, schema] as const,
  procedures: (connectionId: string, schema: string) => [...queryKeys.all, 'procedures', connectionId, schema] as const,
  functionInfo: (connectionId: string, schema: string, name: string, args?: string) => [...queryKeys.all, 'functionInfo', connectionId, schema, name, args] as const,
  functionDependencies: (connectionId: string, schema: string, name: string, args?: string) => [...queryKeys.all, 'functionDependencies', connectionId, schema, name, args] as const,
  processes: (connectionId: string) => [...queryKeys.all, 'processes', connectionId] as const,
  auditLog: (connectionId: string) => [...queryKeys.all, 'auditLog', connectionId] as const,
  systemAuditLog: () => [...queryKeys.all, 'systemAuditLog'] as const,
};

export function invalidateSchemaQueries(qc: QueryClient, connectionId: string) {
  qc.invalidateQueries({
    predicate: (query) => {
      const key = query.queryKey
      return Array.isArray(key) && key[0] === 'query' && key[1] !== 'processes' && key.includes(connectionId)
    },
  })
}

export const connectionKeys = {
  all: ['connections'] as const,
  list: () => [...connectionKeys.all, 'list'] as const,
  detail: (id: string) => [...connectionKeys.all, 'detail', id] as const,
  serverDatabases: (serverId: string) => [...connectionKeys.all, 'server-databases', serverId] as const,
};

// Get schemas for a connection
export function useSchemas(connectionId: string, enabled = true) {
  return useQuery({
    queryKey: queryKeys.schemas(connectionId),
    queryFn: async () => {
      const response = await queryClient.getSchemas({ connectionId });
      return response.schemas;
    },
    enabled: enabled && !!connectionId,
  });
}

// Get tables for a schema
export function useTables(connectionId: string, schema: string, enabled = true) {
  return useQuery({
    queryKey: queryKeys.tables(connectionId, schema),
    queryFn: async () => {
      const response = await queryClient.getTables({ connectionId, schema });
      return response.tables;
    },
    enabled: enabled && !!connectionId && !!schema,
  });
}

// Get columns for a table
export function useColumns(connectionId: string, schema: string, table: string) {
  return useQuery({
    queryKey: queryKeys.columns(connectionId, schema, table),
    queryFn: async () => {
      const response = await queryClient.getColumns({ connectionId, schema, table });
      return response.columns;
    },
    enabled: !!connectionId && !!schema && !!table,
  });
}

// Get table metadata (owner, size, encoding, collation, etc.)
export function useTableInfo(connectionId: string, schema: string, table: string) {
  return useQuery({
    queryKey: queryKeys.tableInfo(connectionId, schema, table),
    queryFn: async () => {
      const response = await queryClient.getTableInfo({ connectionId, schema, table });
      return response.metadata;
    },
    enabled: !!connectionId && !!schema && !!table,
  });
}

// Get indexes for a table
export function useIndexes(connectionId: string, schema: string, table: string, enabled = true) {
  return useQuery({
    queryKey: queryKeys.indexes(connectionId, schema, table),
    queryFn: async () => {
      const response = await queryClient.getIndexes({ connectionId, schema, table });
      return response.indexes;
    },
    enabled: enabled && !!connectionId && !!schema && !!table,
  });
}

// Get constraints for a table (includes reverse FKs in referencedBy)
export function useConstraints(connectionId: string, schema: string, table: string, enabled = true) {
  return useQuery({
    queryKey: queryKeys.constraints(connectionId, schema, table),
    queryFn: async () => {
      const response = await queryClient.getConstraints({ connectionId, schema, table });
      return { constraints: response.constraints, referencedBy: response.referencedBy };
    },
    enabled: enabled && !!connectionId && !!schema && !!table,
  });
}

// Get triggers for a table
export function useTriggers(connectionId: string, schema: string, table: string, enabled = true) {
  return useQuery({
    queryKey: queryKeys.triggers(connectionId, schema, table),
    queryFn: async () => {
      const response = await queryClient.getTriggers({ connectionId, schema, table });
      return response.triggers;
    },
    enabled: enabled && !!connectionId && !!schema && !!table,
  });
}

// Get policies for a table
export function usePolicies(connectionId: string, schema: string, table: string, enabled = true) {
  return useQuery({
    queryKey: queryKeys.policies(connectionId, schema, table),
    queryFn: async () => {
      const response = await queryClient.getPolicies({ connectionId, schema, table });
      return response.policies;
    },
    enabled: enabled && !!connectionId && !!schema && !!table,
  });
}

// Get grants for a table
export function useGrants(connectionId: string, schema: string, table: string, enabled = true) {
  return useQuery({
    queryKey: queryKeys.grants(connectionId, schema, table),
    queryFn: async () => {
      const response = await queryClient.getGrants({ connectionId, schema, table });
      return response.grants;
    },
    enabled: enabled && !!connectionId && !!schema && !!table,
  });
}

// Get materialized views for a schema
export function useMaterializedViews(connectionId: string, schema: string) {
  return useQuery({
    queryKey: queryKeys.materializedViews(connectionId, schema),
    queryFn: async () => {
      const response = await queryClient.getMaterializedViews({ connectionId, schema });
      return response.materializedViews;
    },
    enabled: !!connectionId && !!schema,
  });
}

// Get functions for a schema
export function useFunctions(connectionId: string, schema: string) {
  return useQuery({
    queryKey: queryKeys.functions(connectionId, schema),
    queryFn: async () => {
      const response = await queryClient.getFunctions({ connectionId, schema });
      return response.functions;
    },
    enabled: !!connectionId && !!schema,
  });
}

// Get procedures for a schema
export function useProcedures(connectionId: string, schema: string) {
  return useQuery({
    queryKey: queryKeys.procedures(connectionId, schema),
    queryFn: async () => {
      const response = await queryClient.getProcedures({ connectionId, schema });
      return response.procedures;
    },
    enabled: !!connectionId && !!schema,
  });
}

// Get function/procedure info (detailed metadata + definition)
export function useFunctionInfo(connectionId: string, schema: string, name: string, args?: string) {
  return useQuery({
    queryKey: queryKeys.functionInfo(connectionId, schema, name, args),
    queryFn: async () => {
      const response = await queryClient.getFunctionInfo({ connectionId, schema, name, arguments: args });
      return response.metadata;
    },
    enabled: !!connectionId && !!schema && !!name,
  });
}

// Get function/procedure dependencies
export function useFunctionDependencies(connectionId: string, schema: string, name: string, args?: string) {
  return useQuery({
    queryKey: queryKeys.functionDependencies(connectionId, schema, name, args),
    queryFn: async () => {
      const response = await queryClient.getFunctionDependencies({ connectionId, schema, name, arguments: args });
      return response.dependencies;
    },
    enabled: !!connectionId && !!schema && !!name,
  });
}

// Reads an ExecuteSQL stream: the first message has the PID, then the rows come in batches (the
// columns with the first batch), and the last message has the row count, time and any error.
export async function collectExecuteSQL(responses: AsyncIterable<ExecuteSQLResponse>, onPid?: (pid: number) => void) {
  let columns: ColumnMetadata[] = [];
  const rows: Record<string, unknown>[] = [];
  let last: ExecuteSQLResponse | null = null;

  for await (const response of responses) {
    if (!last && response.backendPid) onPid?.(response.backendPid);
    if (response.columns.length > 0) {
      columns = response.columns.map(col => ({
        name: col.name,
        type: col.type,
        tableName: col.tableName,
        schemaName: col.schemaName,
        isPrimaryKey: col.isPrimaryKey,
        isNullable: col.isNullable,
        hasDefault: col.hasDefault,
      }));
    }
    for (const row of response.rows) {
      const obj: Record<string, unknown> = {};
      for (let i = 0; i < columns.length; i++) obj[columns[i].name] = row.values[i];
      rows.push(obj);
    }
    last = response;
  }

  if (!last) {
    throw new Error('No response received from server');
  }

  return {
    columns,
    rows,
    rowCount: last.rowCount,
    executionTime: last.executionTimeMs,
    error: last.error,
    backendPid: last.backendPid,
    // Set when the backend kept the result (more than RESULT_PAGE_ROWS rows): `rows` is its
    // first page and `rowCount` its total; fetchResultPage returns the other pages.
    resultId: last.resultId || undefined,
  };
}

// A page of a result the backend kept: its rows after the grid's sort and filter, keyed by
// column name as collectExecuteSQL's are, and the position of each in the result.
export interface ResultPage {
  resultId: string;
  offset: number;
  rows: Record<string, unknown>[];
  indexes: number[] | null; // null: the rows from `offset` in the result's own order
  matchingRows: number;
}

export async function fetchResultPage(
  request: { connectionId: string; resultId: string; offset: number; limit: number; sortColumn: string; sortDescending: boolean; filter: string },
  columns: { name: string }[],
  signal?: AbortSignal,
): Promise<ResultPage> {
  const indexes: number[] = [];
  const page: ResultPage = { resultId: request.resultId, offset: request.offset, rows: [], indexes, matchingRows: 0 };
  for await (const response of queryClient.fetchResultRows(request, { signal })) {
    for (const row of response.rows) {
      const obj: Record<string, unknown> = {};
      for (let i = 0; i < columns.length; i++) obj[columns[i].name] = row.values[i];
      page.rows.push(obj);
    }
    indexes.push(...response.rowIndexes);
    page.matchingRows = response.matchingRows;
  }
  return page;
}

// Every row of a kept result in its own order ('' for NULL, as ExecuteSQL sends them), a page
// at a time, with each row's position in the result.
export async function* resultRowBatches(connectionId: string, resultId: string, signal?: AbortSignal) {
  for (let offset = 0; ; offset += RESULT_PAGE_ROWS) {
    let received = 0;
    for await (const response of queryClient.fetchResultRows({ connectionId, resultId, offset, limit: RESULT_PAGE_ROWS }, { signal })) {
      received += response.rows.length;
      yield { rows: response.rows.map((row) => row.values), indexes: response.rowIndexes };
    }
    if (received < RESULT_PAGE_ROWS) return;
  }
}

// Lets the backend drop a result it kept. Best effort: it lets results go after an hour anyway.
export function releaseResult(connectionId: string, resultId: string) {
  queryClient.releaseResult({ connectionId, resultId }).catch(() => {});
}

// Execute SQL (streaming; see collectExecuteSQL)
export function useExecuteSQL() {
  return useMutation({
    mutationFn: ({
      connectionId,
      sql,
      queryId,
      searchPath,
      onPid,
    }: {
      connectionId: string
      sql: string
      queryId?: string
      searchPath?: string  // PostgreSQL search_path (e.g., "myschema, public")
      onPid?: (pid: number) => void
    }) => collectExecuteSQL(queryClient.executeSQL({ connectionId, sql, queryId, searchPath }), onPid),
  });
}

// Desktop app: writes a table or a query's rows to the file a chooseExportFile() token names.
// Streams progress (rows so far); aborting the signal cancels the export on the backend.
export async function exportToFile(
  request: {
    connectionId: string
    source: { case: 'table'; value: { schema: string; table: string } } | { case: 'query'; value: { sql: string; searchPath: string } }
    format: string
    fileToken: string
  },
  { signal, onProgress }: { signal: AbortSignal; onProgress: (rows: number) => void },
): Promise<{ rows: number; fileName: string; cellsCut: number }> {
  for await (const response of queryClient.exportToFile(request, { signal })) {
    if (response.done) return { rows: Number(response.rows), fileName: response.fileName, cellsCut: response.cellsCut }
    onProgress(Number(response.rows))
  }
  throw new Error('The export ended before it finished')
}

// ---- Imports from a file (desktop app only, SPEC-data-import.md)

export interface ImportFileOptions {
  format: string
  header: boolean
  delimiter: string  // CSV: '' to detect it
  sheet: string      // Excel: '' for the first
}

// The file's columns with guessed types, its first rows, sheets and delimiter. Read again for
// each change of options; never cached, as the file may change on disk.
export function useImportPreview(connectionId: string, fileToken: string | undefined, options: ImportFileOptions) {
  return useQuery({
    queryKey: ['importPreview', connectionId, fileToken, options] as const,
    queryFn: () => queryClient.previewImportFile({ connectionId, fileToken, options }),
    enabled: !!fileToken,
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
  })
}

export async function importFromFile(
  request: {
    connectionId: string
    fileToken: string
    options: ImportFileOptions
    schema: string
    table: string
    createTable?: boolean
    mode: string
    columns: { name: string; fileColumn: number; type?: string }[]
  },
  { signal, onProgress }: { signal: AbortSignal; onProgress: (rows: number) => void },
): Promise<{ rows: number }> {
  for await (const response of queryClient.importFromFile(request, { signal })) {
    if (response.done) return { rows: Number(response.rows) }
    onProgress(Number(response.rows))
  }
  throw new Error('The import ended before it finished')
}

// ---- SQL files: running and dumping them (desktop app only, SPEC-sql-files.md)

export type RunSqlFileMode = 'transaction' | 'statements'

export interface RunSqlFileProgress {
  statements: number  // ran without an error
  failed: number
  bytesRead: number
}

export interface RunSqlFileResult extends RunSqlFileProgress {
  outcome: 'completed' | 'failed'  // failed: the run stopped at an error
  errors: { line: number; message: string }[]  // the first 1,000; each message starts with its line
  skipped: { line: number; setting: string }[]  // the first 1,000 SETs of settings the server doesn't have
}

export async function runSqlFile(
  request: { connectionId: string; fileToken: string; mode: RunSqlFileMode; continueOnError: boolean; searchPath: string },
  { signal, onProgress }: { signal: AbortSignal; onProgress: (progress: RunSqlFileProgress) => void },
): Promise<RunSqlFileResult> {
  for await (const response of queryClient.runSqlFile(request, { signal })) {
    const progress = { statements: Number(response.statements), failed: Number(response.failed), bytesRead: Number(response.bytesRead) }
    if (response.done) {
      return {
        ...progress,
        outcome: response.outcome === 'completed' ? 'completed' : 'failed',
        errors: response.errors.map(({ line, message }) => ({ line, message })),
        skipped: response.skipped.map(({ line, setting }) => ({ line, setting })),
      }
    }
    onProgress(progress)
  }
  throw new Error('The run ended before it finished')
}

export async function dumpToFile(
  request: {
    connectionId: string
    fileToken: string
    scope: 'database' | 'schema' | 'table'
    schema: string
    table: string
    content: 'structure_and_data' | 'structure' | 'data'
    ownersAndPrivileges: boolean
    clean: boolean
    inserts: boolean
  },
  { signal, onProgress }: { signal: AbortSignal; onProgress: (current: string) => void },
): Promise<{ fileName: string; size: number }> {
  for await (const response of queryClient.dumpToFile(request, { signal })) {
    if (response.done) return { fileName: response.fileName, size: Number(response.size) }
    onProgress(response.current)
  }
  throw new Error('The dump ended before it finished')
}

// Cancel a running query
export function useCancelQuery() {
  return useMutation({
    mutationFn: async ({ connectionId, queryId }: { connectionId: string; queryId: string }) => {
      const response = await queryClient.cancelQuery({ connectionId, queryId });
      return {
        cancelled: response.cancelled,
        error: response.error,
      };
    },
  });
}

// List connections from config
export function useConnections() {
  return useQuery({
    queryKey: connectionKeys.list(),
    queryFn: async () => {
      const response = await connectionClient.listConnections({});
      return response.connections;
    },
  });
}

// Settings mode: one saved server's databases, for the picker's database dropdown. The
// backend discovers them the first time since launch and returns the saved list after that.
export function useServerDatabases(serverId: string) {
  const qc = useQueryClient();
  return useQuery({
    queryKey: connectionKeys.serverDatabases(serverId),
    queryFn: async () => {
      const response = await connectionClient.listServerDatabases({ serverId });
      // Discovery may have found or dropped databases: refetch the full list, which the
      // app checks a database against before opening it.
      const listed = (qc.getQueryData<Connection[]>(connectionKeys.list()) ?? []).filter((c) => c.serverId === serverId).map((c) => c.id);
      const found = response.connections.map((c) => c.id);
      if (listed.length !== found.length || found.some((id) => !listed.includes(id))) {
        qc.invalidateQueries({ queryKey: connectionKeys.list() });
      }
      return response;
    },
    enabled: !!serverId,
    staleTime: Infinity, // the backend decides when to discover again
  });
}

// Get active processes for a connection
export function useActiveProcesses(connectionId: string, enabled = true) {
  return useQuery({
    queryKey: queryKeys.processes(connectionId),
    queryFn: async () => {
      const response = await queryClient.getActiveSessions({ connectionId });
      if (response.error) throw new Error(response.error);
      return response.sessions;
    },
    enabled: enabled && !!connectionId,
    refetchInterval: LIVE_QUERY_REFETCH_INTERVAL_MS,
  });
}

// Terminate a process
export function useTerminateProcess() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ connectionId, pid }: { connectionId: string; pid: number }) => {
      const response = await queryClient.terminateSession({ connectionId, pid });
      if (response.error) throw new Error(response.error);
      return response.success;
    },
    onSuccess: (_, { connectionId }) => {
      qc.invalidateQueries({ queryKey: queryKeys.processes(connectionId) });
    },
  });
}

export function useAuditLogEntries(connectionId: string, enabled = true) {
  return useQuery({
    queryKey: queryKeys.auditLog(connectionId),
    queryFn: async () => {
      const response = await queryClient.getAuditLogEntries({ connectionId, limit: AUDIT_LOG_FETCH_LIMIT });
      return response.entries;
    },
    enabled: enabled && !!connectionId,
    refetchInterval: LIVE_QUERY_REFETCH_INTERVAL_MS,
  });
}

// System-level audit entries (auth.login / auth.logout). Owner-gated server-side, so
// only enable the query for instance owners.
export function useSystemAuditLogEntries(enabled = true) {
  return useQuery({
    queryKey: queryKeys.systemAuditLog(),
    queryFn: async () => {
      const response = await queryClient.getSystemAuditLogEntries({ limit: AUDIT_LOG_FETCH_LIMIT });
      return response.entries;
    },
    enabled,
    refetchInterval: LIVE_QUERY_REFETCH_INTERVAL_MS,
  });
}

// Refresh AI schema cache
export function useRefreshSchemaCache() {
  return useMutation({
    mutationFn: async ({ connectionId, schemas }: { connectionId: string; schemas?: string[] }) => {
      const response = await aiClient.refreshSchemaCache({
        connectionId,
        schemas: schemas || [],
      });
      if (response.error) throw new Error(response.error);
      return response.success;
    },
  });
}

// Test connection health (returns success/error/latency)
export function useConnectionHealth(connectionId: string, enabled = true) {
  return useQuery({
    queryKey: [...connectionKeys.all, 'health', connectionId],
    queryFn: async () => {
      const response = await connectionClient.testConnection({ id: connectionId });
      return {
        success: response.success,
        error: response.error,
        latencyMs: response.latencyMs,
      };
    },
    enabled: enabled && !!connectionId,
    staleTime: 60000, // Cache for 60 seconds
    retry: 1, // Only retry once on failure
  });
}

// ---- Data migration (SPEC-data-migration.md); its imports stay here, with the rest of it

import type { PlainMessage } from '@bufbuild/protobuf';
import type { MigrateDataResponse, MigrationRequest } from '../gen/query_pb';

// The tables of the given schemas, with their kind and estimated rows: the source's to
// choose from, the target's to mark the ones that exist.
export function useMigrationTables(connectionId: string, schemas: string[]) {
  return useQuery({
    queryKey: [...queryKeys.all, 'migrationTables', connectionId, schemas] as const,
    queryFn: async () => (await queryClient.listMigrationTables({ connectionId, schemas })).tables,
    enabled: !!connectionId && schemas.length > 0,
  });
}

export type MigrationRequestInit = PlainMessage<MigrationRequest>

// Review: the plan, read from both databases as they are now; never cached
export function usePlanMigration(request: MigrationRequestInit, enabled: boolean) {
  return useQuery({
    queryKey: ['migrationPlan', request] as const,
    queryFn: () => queryClient.planMigration(request),
    enabled,
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
}

export async function migrateData(
  request: MigrationRequestInit,
  { signal, onProgress }: { signal: AbortSignal; onProgress: (response: MigrateDataResponse) => void },
): Promise<MigrateDataResponse> {
  for await (const response of queryClient.migrateData(request, { signal })) {
    if (response.done) return response;
    onProgress(response);
  }
  throw new Error('The migration ended before it finished');
}
