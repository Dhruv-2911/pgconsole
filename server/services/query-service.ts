import { ConnectError, Code } from "@connectrpc/connect";
import type { ServiceImpl } from "@connectrpc/connect";
import { QueryService } from "../../src/gen/query_connect";
import { getConnectionById, isOwner } from "../lib/config";
import { createClient, formatAppName, buildConnectionDetails, type ConnectionDetails } from "../lib/db";
import type postgres from "postgres";
import { getUserFromContext } from "../connect";
import { hasPermission, requirePermission, requirePermissions, requireAnyPermission } from "../lib/iam";
import { detectRequiredPermissions } from "../lib/sql-permissions";
import { buildExecutableSql, formatExecutionError } from "../lib/execute-sql";
import { auditSQL, auditExport, auditImport, auditDump, auditSqlFile, listAuditEvents, listSystemAuditEvents, type AuditEvent } from "../lib/audit";
import { AUDIT_LOG_FETCH_LIMIT, AUDIT_LOG_DEFAULT_LIMIT, RESULT_GONE_MESSAGE, RESULT_PAGE_ROWS } from "../../src/lib/constants";
import path from "node:path";
import type { Permission } from "../lib/config";
import { EXPORT_FILE_FORMATS, ExportCancelledError, exportToFile, getExportFileRegistry, getImportFileRegistry, getSqlFileRegistry, isSingleSelect, sourceSql, type ExportSource } from "../lib/export-file";
import { ImportCancelledError, importFile, previewImport, type ImportMode } from "../lib/import-file";
import { IMPORT_FORMATS, ImportFileError, type ImportFormat, type ImportOptions } from "../lib/import/types";
import { isDemoMode } from "../lib/config";
import { getUserPermissions } from "../lib/iam";
import { auditMigration, type MigratedTable } from "../lib/audit";
import { listMigrationTables } from "../lib/migration/catalog";
import type { ExistingAction, MigrationPlan, MigrationRequest } from "../lib/migration/plan";
import { migrate, MigrationCancelledError, MigrationPlanError, newProgress, previewMigration, type ForeignKeyResult, type TableResult } from "../lib/migration/run";
import type { MigrationRequest as MigrationRequestMessage } from "../../src/gen/query_pb";
import type { HandlerContext } from "@connectrpc/connect";
import type { ImportFileOptions as ImportFileOptionsMessage } from "../../src/gen/query_pb";
import type { ExportFormat } from "../../src/lib/export/formats";
import { ExcelRowLimitError } from "../../src/lib/export/xlsx";
import { DUMP_CONTENTS, DumpCancelledError, dumpToFile, type DumpContent, type DumpScope } from "../lib/dump-file";
import { PgDumpNotFoundError, getBundledPgDump } from "../lib/pg-tools";
import { getPgDumpPath } from "../lib/settings/store";
import { RUN_MODES, RunCancelledError, runSqlFile, type RunMode } from "../lib/sql-file/run";
import { resultStore, type ResultValue } from "../lib/result-store";

// Track active queries by queryId -> { pid, connectionDetails, email }
const activeQueries = new Map<string, { pid: number; details: ConnectionDetails; email: string }>();

// ExecuteSQL and FetchResultRows send rows in batches of at most this many rows, or about this
// much text.
const RESULT_BATCH_ROWS = 1000;
const RESULT_BATCH_BYTES = 1024 * 1024;

// Rows of text (null for NULL) as Row messages, in batches; '' stands for NULL, as it always has.
function* rowBatches(rows: Iterable<ResultValue[]>) {
  let batch: { values: string[] }[] = [];
  let batchBytes = 0;
  for (const row of rows) {
    const values = row.map((value) => value ?? "");
    batch.push({ values });
    for (const value of values) batchBytes += value.length;
    if (batch.length >= RESULT_BATCH_ROWS || batchBytes >= RESULT_BATCH_BYTES) {
      yield batch;
      batch = [];
      batchBytes = 0;
    }
  }
  yield batch;
}

// Map an in-memory audit event to the wire AuditLogEntry. Fields absent on a given
// event kind map to undefined (numbers, so presence is preserved) or '' (strings).
function toAuditLogEntry(event: AuditEvent) {
  return {
    timestamp: event.ts,
    actor: event.actor,
    action: event.action,
    connection: 'connection' in event ? event.connection : '',
    database: 'database' in event ? event.database : '',
    sql: 'sql' in event ? event.sql
      : event.action === 'data.import' ? `${event.mode} ${event.table} from ${event.file}`
      : event.action === 'data.dump' ? `dump ${event.scope} ${event.object} (${event.content}) to ${event.file}`
      : event.action === 'sql.file' ? `run ${event.file} (${event.mode})`
      : event.action === 'data.migrate' ? `${event.role === 'source' ? 'to' : 'from'} ${event.other_connection}/${event.other_database}: ${event.tables.map((t) => `${t.action} ${event.role === 'source' ? t.table : t.target}`).join(', ')}`
      : '',
    success: 'success' in event ? event.success : true,
    durationMs: 'duration_ms' in event ? event.duration_ms : undefined,
    rowCount: 'row_count' in event && event.row_count !== undefined ? event.row_count : undefined,
    error: 'error' in event && event.error ? event.error : '',
    format: 'format' in event ? event.format : '',
    source: 'source' in event && event.source ? event.source : '',
    tool: 'tool' in event && event.tool ? event.tool : '',
    agent: 'agent' in event && event.agent ? event.agent : '',
    provider: 'provider' in event ? event.provider : '',
    ip: 'ip' in event ? event.ip : '',
  };
}

function getConnectionDetails(connectionId: string): ConnectionDetails {
  const details = buildConnectionDetails(connectionId);
  if (!details) {
    throw new ConnectError("Connection not found", Code.NotFound);
  }
  return details;
}

async function withConnection<T>(
  details: ConnectionDetails,
  fn: (sql: ReturnType<typeof postgres>) => Promise<T>,
  appUser?: string
): Promise<T> {
  const client = createClient(details, appUser);

  try {
    return await fn(client);
  } catch (err) {
    // Re-throw as ConnectError to preserve the error message
    const message = err instanceof Error ? err.message : "Connection failed";
    throw new ConnectError(message, Code.Unavailable);
  } finally {
    await client.end();
  }
}

interface ColumnMeta {
  name: string;
  type: string;
  tableName: string;
  schemaName: string;
  isPrimaryKey: boolean;
  isNullable: boolean;
  hasDefault: boolean;
}

// `client` returns every value as text (createClient's `text` option): OIDs go in as an array
// literal, and column names come back as JSON.
async function getColumnMetadata(
  client: ReturnType<typeof postgres>,
  columns: { name: string; type: number; table?: number }[]
): Promise<ColumnMeta[]> {
  if (columns.length === 0) return [];

  // Get unique table OIDs (filter out 0 which means no table)
  const tableOids = [...new Set(columns.map(c => c.table).filter(t => t && t > 0))];

  // Get type names
  const typeOids = [...new Set(columns.map(c => c.type))];
  const typeRows = await client`
    SELECT oid::int as oid, typname
    FROM pg_type
    WHERE oid = ANY(${`{${typeOids.join(',')}}`}::oid[])
  `;
  const oidToType = new Map<number, string>();
  for (const row of typeRows) {
    oidToType.set(Number(row.oid), row.typname as string);
  }

  // Get table info, primary key columns, column nullability, and columns with defaults
  const tableInfo = new Map<number, { schema: string; table: string; pkColumns: Set<string>; notNullColumns: Set<string>; defaultColumns: Set<string> }>();
  if (tableOids.length > 0) {
    const tableRows = await client`
      SELECT
        c.oid::int as oid,
        n.nspname as schema_name,
        c.relname as table_name,
        COALESCE(
          (SELECT json_agg(a.attname)
           FROM pg_constraint con
           JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = ANY(con.conkey)
           WHERE con.conrelid = c.oid AND con.contype = 'p'),
          '[]'
        ) as pk_columns,
        COALESCE(
          (SELECT json_agg(a.attname)
           FROM pg_attribute a
           WHERE a.attrelid = c.oid AND a.attnum > 0 AND a.attnotnull),
          '[]'
        ) as not_null_columns,
        COALESCE(
          (SELECT json_agg(a.attname)
           FROM pg_attribute a
           WHERE a.attrelid = c.oid AND a.attnum > 0 AND a.atthasdef),
          '[]'
        ) as default_columns
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.oid = ANY(${`{${tableOids.join(',')}}`}::oid[])
    `;
    for (const row of tableRows) {
      tableInfo.set(Number(row.oid), {
        schema: row.schema_name as string,
        table: row.table_name as string,
        pkColumns: new Set(JSON.parse(row.pk_columns as string) as string[]),
        notNullColumns: new Set(JSON.parse(row.not_null_columns as string) as string[]),
        defaultColumns: new Set(JSON.parse(row.default_columns as string) as string[]),
      });
    }
  }

  return columns.map(col => {
    const info = col.table ? tableInfo.get(col.table) : undefined;
    const isNotNull = info?.notNullColumns.has(col.name) || false;
    return {
      name: col.name,
      type: oidToType.get(col.type) || 'unknown',
      tableName: info?.table || '',
      schemaName: info?.schema || '',
      isPrimaryKey: info?.pkColumns.has(col.name) || false,
      isNullable: !isNotNull,
      hasDefault: info?.defaultColumns.has(col.name) || false,
    };
  });
}

export const queryServiceHandlers: ServiceImpl<typeof QueryService> = {
  async *executeSQL(req, context) {
    if (!req.connectionId) {
      throw new ConnectError("connection_id is required", Code.InvalidArgument);
    }
    if (!req.sql?.trim()) {
      throw new ConnectError("sql is required", Code.InvalidArgument);
    }

    const user = await getUserFromContext(context.values);
    if (!user) {
      throw new ConnectError('Authentication required', Code.Unauthenticated);
    }

    // Determine required permissions and statement analysis
    let analysis: Awaited<ReturnType<typeof detectRequiredPermissions>>;
    try {
      analysis = await detectRequiredPermissions(req.sql);
    } catch (err) {
      throw new ConnectError(err instanceof Error ? err.message : String(err), Code.InvalidArgument);
    }
    requirePermissions(user, req.connectionId, analysis.permissions, `execute query`);

    const details = getConnectionDetails(req.connectionId);
    const queryId = req.queryId;
    const client = createClient(details, user.email, { text: true });

    const start = Date.now();
    let backendPid = 0;

    // The exact text sent to Postgres (multi-statement batches are transaction-wrapped). Built
    // before the try so the catch can pass it to formatExecutionError — error `position` offsets
    // index into this string, not the raw req.sql.
    const executableSql = buildExecutableSql(req.sql, analysis);

    try {
      // Get backend PID for cancellation support and monitoring correlation
      const pidResult = await client`SELECT pg_backend_pid() as pid`;
      backendPid = Number(pidResult[0]?.pid ?? 0);

      if (queryId && backendPid) {
        activeQueries.set(queryId, { pid: backendPid, details, email: user.email });
      }

      // Set search_path if provided
      if (req.searchPath) {
        // Quote each schema name to safely escape
        const schemas = req.searchPath.split(',').map(s => {
          const trimmed = s.trim()
          return `"${trimmed.replace(/"/g, '""')}"`
        })
        await client.unsafe(`SET search_path TO ${schemas.join(', ')}`);
      }

      // First, yield just the PID so client can display it during execution
      yield {
        columns: [],
        rows: [],
        rowCount: 0,
        executionTimeMs: 0,
        error: "",
        backendPid,
      };

      // Rows as arrays of PostgreSQL's text (null for NULL)
      const result = await client.unsafe(executableSql).values();

      const executionTimeMs = Date.now() - start;

      // Extract column metadata
      let columnMeta: ColumnMeta[] = [];
      if (result.columns) {
        columnMeta = await getColumnMetadata(
          client,
          result.columns.map(col => ({
            name: col.name,
            type: col.type,
            table: col.table,
          }))
        );
      } else if (result.length > 0) {
        // Fallback: no metadata available
        columnMeta = Object.keys(result[0]).map(name => ({
          name,
          type: 'unknown',
          tableName: '',
          schemaName: '',
          isPrimaryKey: false,
          isNullable: true,
          hasDefault: false,
        }));
      }

      auditSQL(user.email, req.connectionId, details.database, req.sql, true, executionTimeMs, result.length)

      // Send the rows in batches (the columns go with the first): one message for a whole result
      // makes both ends build a single string or buffer the size of the result, and the browser's
      // Connect client copies everything it has buffered for each network chunk it receives.
      let columnsToSend = columnMeta.map(cm => ({
        name: cm.name,
        type: cm.type,
        tableName: cm.tableName,
        schemaName: cm.schemaName,
        isPrimaryKey: cm.isPrimaryKey,
        isNullable: cm.isNullable,
        hasDefault: cm.hasDefault,
      }));
      // Booleans still read true and false, the values the grid's editor offers.
      const isBool = (result.columns ?? []).map(col => col.type === 16);
      const toText = (val: unknown, i: number): ResultValue => {
        if (val === null || val === undefined) return null;
        if (typeof val === "string") return isBool[i] ? (val === "t" ? "true" : "false") : val;
        // A multi-statement batch resolves to its statements' results, which are not text
        return JSON.stringify(val);
      };
      const rows = result as unknown as unknown[][];

      // More rows than the grid's page: the backend keeps them (as text, in place) and sends the
      // first page; the grid fetches the others with FetchResultRows.
      let resultId = "";
      let rowsToSend: ResultValue[][];
      if (rows.length > RESULT_PAGE_ROWS) {
        for (const row of rows) {
          for (let i = 0; i < columnMeta.length; i++) row[i] = toText(row[i], i);
        }
        resultId = resultStore.keep({
          owner: user.email,
          connectionId: req.connectionId,
          columns: columnMeta.map(cm => ({ name: cm.name, type: cm.type })),
          rows: rows as ResultValue[][],
        });
        rowsToSend = rows.slice(0, RESULT_PAGE_ROWS) as ResultValue[][];
      } else {
        rowsToSend = rows.map(row => columnMeta.map((_, i) => toText(row[i], i)));
      }

      const batches = [...rowBatches(rowsToSend)];
      for (const batch of batches.slice(0, -1)) {
        yield { columns: columnsToSend, rows: batch, backendPid };
        columnsToSend = [];
      }

      // The last batch, with the totals
      yield {
        columns: columnsToSend,
        rows: batches[batches.length - 1],
        rowCount: result.count ?? result.length,
        executionTimeMs,
        error: "",
        backendPid,
        resultId,
      };
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : "Query execution failed";
      const executionTimeMs = Date.now() - start;

      // Build a richer error with line context, detail, and hint from PostgreSQL. Format against
      // the executed SQL so the error `position` maps to the right line.
      const fullError = formatExecutionError(err, executableSql);

      auditSQL(user.email, req.connectionId, details.database, req.sql, false, executionTimeMs, undefined, errorMessage)
      yield {
        columns: [],
        rows: [],
        rowCount: 0,
        executionTimeMs,
        error: fullError,
        backendPid,
      };
    } finally {
      // Clean up
      if (queryId) {
        activeQueries.delete(queryId);
      }
      await client.end();
    }
  },

  async cancelQuery(req, context) {
    if (!req.connectionId) {
      throw new ConnectError("connection_id is required", Code.InvalidArgument);
    }
    if (!req.queryId) {
      throw new ConnectError("query_id is required", Code.InvalidArgument);
    }

    const user = await getUserFromContext(context.values);
    if (!user) {
      throw new ConnectError('Authentication required', Code.Unauthenticated);
    }

    const queryInfo = activeQueries.get(req.queryId);
    if (!queryInfo) {
      return {
        cancelled: false,
        error: "Query not found or already completed",
      };
    }

    // Check permission: user can cancel own query, or needs admin for others
    const isOwnQuery = queryInfo.email === user.email;
    if (!isOwnQuery && !hasPermission(user.email, req.connectionId, 'admin')) {
      throw new ConnectError("Permission denied: cancelling others' queries requires admin permission", Code.PermissionDenied);
    }

    try {
      // Use a separate connection to cancel the query
      const result = await withConnection(queryInfo.details, async (sql) => {
        const cancelResult = await sql`SELECT pg_cancel_backend(${queryInfo.pid}) as cancelled`;
        return cancelResult[0]?.cancelled as boolean;
      }, user.email);

      return {
        cancelled: result ?? false,
        error: "",
      };
    } catch (err) {
      return {
        cancelled: false,
        error: err instanceof Error ? err.message : "Failed to cancel query",
      };
    }
  },

  async getSchemas(req, context) {
    if (!req.connectionId) {
      throw new ConnectError("connection_id is required", Code.InvalidArgument);
    }

    const user = await getUserFromContext(context.values);
    requireAnyPermission(user, req.connectionId);

    const details = getConnectionDetails(req.connectionId);

    const schemas = await withConnection(details, async (sql) => {
      const rows = await sql`
        SELECT schema_name
        FROM information_schema.schemata
        WHERE schema_name NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
        ORDER BY schema_name
      `;
      return rows.map((r: { schema_name: string }) => r.schema_name);
    }, user?.email);

    return { schemas };
  },

  async getTables(req, context) {
    if (!req.connectionId) {
      throw new ConnectError("connection_id is required", Code.InvalidArgument);
    }
    if (!req.schema) {
      throw new ConnectError("schema is required", Code.InvalidArgument);
    }

    const user = await getUserFromContext(context.values);
    requireAnyPermission(user, req.connectionId);

    const details = getConnectionDetails(req.connectionId);

    const tables = await withConnection(details, async (sql) => {
      const rows = await sql`
        SELECT table_name, table_type
        FROM information_schema.tables
        WHERE table_schema = ${req.schema}
        ORDER BY table_type, table_name
      `;
      return rows.map((r: { table_name: string; table_type: string }) => ({
        name: r.table_name,
        type: r.table_type === "VIEW" ? "view" : "table",
      }));
    }, user?.email);

    return { tables };
  },

  async getColumns(req, context) {
    if (!req.connectionId) {
      throw new ConnectError("connection_id is required", Code.InvalidArgument);
    }
    if (!req.schema) {
      throw new ConnectError("schema is required", Code.InvalidArgument);
    }
    if (!req.table) {
      throw new ConnectError("table is required", Code.InvalidArgument);
    }

    const user = await getUserFromContext(context.values);
    requireAnyPermission(user, req.connectionId);

    const details = getConnectionDetails(req.connectionId);

    const columns = await withConnection(details, async (sql) => {
      // Use pg_attribute directly to support tables, views, AND materialized views
      // information_schema.columns doesn't include materialized views
      const rows = await sql`
        SELECT
          a.attname as column_name,
          CASE WHEN t.typtype = 'b' AND t.typelem != 0 AND t.typname LIKE '\\_%'
            THEN (SELECT et.typname FROM pg_catalog.pg_type et WHERE et.oid = t.typelem) || '[]'
            ELSE t.typname
          END as data_type,
          NOT a.attnotnull as is_nullable,
          COALESCE(
            (SELECT true FROM pg_catalog.pg_constraint con
             WHERE con.conrelid = c.oid
               AND con.contype = 'p'
               AND a.attnum = ANY(con.conkey)),
            false
          ) as is_primary_key,
          pg_catalog.pg_get_expr(d.adbin, d.adrelid) as default_value,
          col_description(c.oid, a.attnum) as comment,
          a.attgenerated <> '' as is_generated
        FROM pg_catalog.pg_attribute a
        JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
        LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE n.nspname = ${req.schema}
          AND c.relname = ${req.table}
          AND a.attnum > 0
          AND NOT a.attisdropped
        ORDER BY a.attnum
      `;
      return rows.map((r: {
        column_name: string;
        data_type: string;
        is_nullable: boolean;
        is_primary_key: boolean;
        default_value: string | null;
        comment: string | null;
        is_generated: boolean;
      }) => ({
        name: r.column_name,
        type: r.data_type,
        nullable: r.is_nullable,
        isPrimaryKey: r.is_primary_key,
        defaultValue: r.default_value ?? '',
        comment: r.comment ?? '',
        isGenerated: r.is_generated,
      }));
    }, user?.email);

    return { columns };
  },

  async getTableInfo(req, context) {
    if (!req.connectionId) {
      throw new ConnectError("connection_id is required", Code.InvalidArgument);
    }
    if (!req.schema) {
      throw new ConnectError("schema is required", Code.InvalidArgument);
    }
    if (!req.table) {
      throw new ConnectError("table is required", Code.InvalidArgument);
    }

    const user = await getUserFromContext(context.values);
    requireAnyPermission(user, req.connectionId);

    const details = getConnectionDetails(req.connectionId);

    const metadata = await withConnection(details, async (sql) => {
      // Get metadata from pg_catalog for tables, views, and materialized views
      // relkind: 'r' = table, 'p' = partitioned table, 'v' = view, 'm' = materialized view
      const result = await sql`
        SELECT
          c.relkind as kind,
          pg_get_userbyid(c.relowner) as owner,
          c.reltuples::bigint as row_count,
          CASE WHEN c.relkind IN ('r', 'p', 'm') THEN pg_total_relation_size(c.oid) ELSE 0 END as total_size,
          CASE WHEN c.relkind IN ('r', 'p', 'm') THEN pg_table_size(c.oid) ELSE 0 END as table_size,
          CASE WHEN c.relkind IN ('r', 'p', 'm') THEN pg_indexes_size(c.oid) ELSE 0 END as index_size,
          pg_encoding_to_char(d.encoding) as encoding,
          d.datcollate as collation,
          obj_description(c.oid, 'pg_class') as comment,
          pg_get_viewdef(c.oid, true) as definition
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_database d ON d.datname = current_database()
        WHERE n.nspname = ${req.schema}
          AND c.relname = ${req.table}
          AND c.relkind IN ('r', 'p', 'v', 'm')
      `;

      if (result.length === 0) {
        return {
          owner: "",
          rowCount: BigInt(0),
          totalSize: BigInt(0),
          tableSize: BigInt(0),
          indexSize: BigInt(0),
          encoding: "",
          collation: "",
          comment: "",
          kind: "",
          definition: "",
        };
      }

      const row = result[0];
      const kind = row.kind as string;
      return {
        owner: (row.owner as string) ?? "",
        rowCount: BigInt(row.row_count as number) ?? BigInt(0),
        totalSize: BigInt(row.total_size as number) ?? BigInt(0),
        tableSize: BigInt(row.table_size as number) ?? BigInt(0),
        indexSize: BigInt(row.index_size as number) ?? BigInt(0),
        encoding: (row.encoding as string) ?? "",
        collation: (row.collation as string) ?? "",
        comment: (row.comment as string) ?? "",
        kind: kind === 'r' ? 'table' : kind === 'p' ? 'partitioned_table' : kind === 'v' ? 'view' : kind === 'm' ? 'materialized_view' : '',
        definition: (row.definition as string) ?? "",
      };
    }, user?.email);

    return { metadata };
  },

  async getIndexes(req, context) {
    if (!req.connectionId) {
      throw new ConnectError("connection_id is required", Code.InvalidArgument);
    }
    if (!req.schema) {
      throw new ConnectError("schema is required", Code.InvalidArgument);
    }
    if (!req.table) {
      throw new ConnectError("table is required", Code.InvalidArgument);
    }

    const user = await getUserFromContext(context.values);
    requireAnyPermission(user, req.connectionId);

    const details = getConnectionDetails(req.connectionId);

    const indexes = await withConnection(details, async (sql) => {
      const rows = await sql`
        SELECT
          i.relname as name,
          ix.indisunique as is_unique,
          ix.indisprimary as is_primary,
          am.amname as method,
          array_agg(a.attname ORDER BY array_position(ix.indkey, a.attnum)) as columns,
          pg_get_indexdef(ix.indexrelid) as definition
        FROM pg_index ix
        JOIN pg_class i ON i.oid = ix.indexrelid
        JOIN pg_class t ON t.oid = ix.indrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        JOIN pg_am am ON am.oid = i.relam
        LEFT JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(ix.indkey)
        WHERE n.nspname = ${req.schema}
          AND t.relname = ${req.table}
        GROUP BY i.relname, ix.indisunique, ix.indisprimary, am.amname, ix.indexrelid
        ORDER BY ix.indisprimary DESC, i.relname
      `;
      return rows.map((r: { name: string; is_unique: boolean; is_primary: boolean; method: string; columns: string[]; definition: string }) => ({
        name: r.name,
        isUnique: r.is_unique,
        isPrimary: r.is_primary,
        method: r.method,
        columns: r.columns,
        definition: r.definition,
      }));
    }, user?.email);

    return { indexes };
  },

  async getConstraints(req, context) {
    if (!req.connectionId) {
      throw new ConnectError("connection_id is required", Code.InvalidArgument);
    }
    if (!req.schema) {
      throw new ConnectError("schema is required", Code.InvalidArgument);
    }
    if (!req.table) {
      throw new ConnectError("table is required", Code.InvalidArgument);
    }

    const user = await getUserFromContext(context.values);
    requireAnyPermission(user, req.connectionId);

    const details = getConnectionDetails(req.connectionId);

    const result = await withConnection(details, async (sql) => {
      const rows = await sql`
        WITH target AS (
          SELECT c.oid FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = ${req.schema} AND c.relname = ${req.table}
        )
        -- Forward: constraints on this table
        SELECT
          'constraint' as source,
          con.conname as name,
          CASE con.contype
            WHEN 'p' THEN 'PRIMARY KEY'
            WHEN 'f' THEN 'FOREIGN KEY'
            WHEN 'u' THEN 'UNIQUE'
            WHEN 'c' THEN 'CHECK'
            WHEN 'x' THEN 'EXCLUDE'
          END as type,
          array_agg(a.attname ORDER BY array_position(con.conkey, a.attnum)) FILTER (WHERE a.attname IS NOT NULL) as columns,
          pg_get_constraintdef(con.oid) as definition,
          CASE WHEN con.contype = 'f' THEN
            (SELECT nf.nspname || '.' || cf.relname FROM pg_class cf JOIN pg_namespace nf ON nf.oid = cf.relnamespace WHERE cf.oid = con.confrelid)
          END as ref_table,
          CASE WHEN con.contype = 'f' THEN
            (SELECT array_agg(af.attname ORDER BY array_position(con.confkey, af.attnum))
             FROM pg_attribute af WHERE af.attrelid = con.confrelid AND af.attnum = ANY(con.confkey))
          END as ref_columns
        FROM pg_constraint con
        JOIN target t ON con.conrelid = t.oid
        LEFT JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(con.conkey)
        GROUP BY con.oid, con.conname, con.contype, con.confrelid, con.confkey
        UNION ALL
        -- Reverse: FK constraints from other tables referencing this table
        SELECT
          'referenced_by' as source,
          con.conname as name,
          'FOREIGN KEY' as type,
          (SELECT array_agg(a.attname ORDER BY array_position(con.conkey, a.attnum))
           FROM pg_attribute a WHERE a.attrelid = con.conrelid AND a.attnum = ANY(con.conkey)) as columns,
          pg_get_constraintdef(con.oid) as definition,
          (SELECT ns.nspname || '.' || cs.relname FROM pg_class cs JOIN pg_namespace ns ON ns.oid = cs.relnamespace WHERE cs.oid = con.conrelid) as ref_table,
          (SELECT array_agg(af.attname ORDER BY array_position(con.confkey, af.attnum))
           FROM pg_attribute af WHERE af.attrelid = con.confrelid AND af.attnum = ANY(con.confkey)) as ref_columns
        FROM pg_constraint con
        JOIN target t ON con.confrelid = t.oid
        WHERE con.contype = 'f'
      `;

      const mapRow = (r: { name: string; type: string; columns: string[] | null; definition: string; ref_table: string | null; ref_columns: string[] | null }) => ({
        name: r.name,
        type: r.type,
        columns: r.columns || [],
        definition: r.definition,
        refTable: r.ref_table || '',
        refColumns: r.ref_columns || [],
      });

      const constraints = rows
        .filter((r: { source: string }) => r.source === 'constraint')
        .sort((a: { type: string; name: string }, b: { type: string; name: string }) => {
          const order: Record<string, number> = { 'PRIMARY KEY': 1, 'FOREIGN KEY': 2, 'UNIQUE': 3, 'CHECK': 4, 'EXCLUDE': 5 };
          const diff = (order[a.type] ?? 6) - (order[b.type] ?? 6);
          return diff !== 0 ? diff : a.name.localeCompare(b.name);
        })
        .map(mapRow);

      const referencedBy = rows
        .filter((r: { source: string }) => r.source === 'referenced_by')
        .map(mapRow);

      return { constraints, referencedBy };
    }, user?.email);

    return result;
  },

  async getTriggers(req, context) {
    if (!req.connectionId) {
      throw new ConnectError("connection_id is required", Code.InvalidArgument);
    }
    if (!req.schema) {
      throw new ConnectError("schema is required", Code.InvalidArgument);
    }
    if (!req.table) {
      throw new ConnectError("table is required", Code.InvalidArgument);
    }

    const user = await getUserFromContext(context.values);
    requireAnyPermission(user, req.connectionId);

    const details = getConnectionDetails(req.connectionId);

    const triggers = await withConnection(details, async (sql) => {
      const rows = await sql`
        SELECT
          t.tgname as name,
          CASE
            WHEN t.tgtype & 2 = 2 THEN 'BEFORE'
            WHEN t.tgtype & 64 = 64 THEN 'INSTEAD OF'
            ELSE 'AFTER'
          END as timing,
          array_to_string(ARRAY[
            CASE WHEN t.tgtype & 4 = 4 THEN 'INSERT' END,
            CASE WHEN t.tgtype & 8 = 8 THEN 'DELETE' END,
            CASE WHEN t.tgtype & 16 = 16 THEN 'UPDATE' END,
            CASE WHEN t.tgtype & 32 = 32 THEN 'TRUNCATE' END
          ]::text[], ' OR ') as event,
          CASE WHEN t.tgtype & 1 = 1 THEN 'ROW' ELSE 'STATEMENT' END as level,
          p.proname as function,
          t.tgenabled != 'D' as enabled
        FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_proc p ON p.oid = t.tgfoid
        WHERE n.nspname = ${req.schema}
          AND c.relname = ${req.table}
          AND NOT t.tgisinternal
        ORDER BY t.tgname
      `;
      return rows.map((r: { name: string; timing: string; event: string; level: string; function: string; enabled: boolean }) => ({
        name: r.name,
        timing: r.timing,
        event: r.event,
        level: r.level,
        function: r.function,
        enabled: r.enabled,
      }));
    }, user?.email);

    return { triggers };
  },

  async getPolicies(req, context) {
    if (!req.connectionId) {
      throw new ConnectError("connection_id is required", Code.InvalidArgument);
    }
    if (!req.schema) {
      throw new ConnectError("schema is required", Code.InvalidArgument);
    }
    if (!req.table) {
      throw new ConnectError("table is required", Code.InvalidArgument);
    }

    const user = await getUserFromContext(context.values);
    requireAnyPermission(user, req.connectionId);

    const details = getConnectionDetails(req.connectionId);

    const policies = await withConnection(details, async (sql) => {
      const rows = await sql`
        SELECT
          pol.polname as name,
          CASE pol.polcmd
            WHEN 'r' THEN 'SELECT'
            WHEN 'a' THEN 'INSERT'
            WHEN 'w' THEN 'UPDATE'
            WHEN 'd' THEN 'DELETE'
            WHEN '*' THEN 'ALL'
          END as command,
          CASE WHEN pol.polpermissive THEN 'PERMISSIVE' ELSE 'RESTRICTIVE' END as permissive,
          CASE WHEN pol.polroles = '{0}' THEN ARRAY['PUBLIC']
               ELSE ARRAY(SELECT rolname FROM pg_roles WHERE oid = ANY(pol.polroles))
          END as roles,
          pg_get_expr(pol.polqual, pol.polrelid) as using_expr,
          pg_get_expr(pol.polwithcheck, pol.polrelid) as check_expr
        FROM pg_policy pol
        JOIN pg_class c ON c.oid = pol.polrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ${req.schema}
          AND c.relname = ${req.table}
        ORDER BY pol.polname
      `;
      return rows.map((r: { name: string; command: string; permissive: string; roles: string[]; using_expr: string | null; check_expr: string | null }) => ({
        name: r.name,
        command: r.command,
        permissive: r.permissive,
        roles: r.roles,
        usingExpr: r.using_expr || '',
        checkExpr: r.check_expr || '',
      }));
    }, user?.email);

    return { policies };
  },

  async getGrants(req, context) {
    if (!req.connectionId) {
      throw new ConnectError("connection_id is required", Code.InvalidArgument);
    }
    if (!req.schema) {
      throw new ConnectError("schema is required", Code.InvalidArgument);
    }
    if (!req.table) {
      throw new ConnectError("table is required", Code.InvalidArgument);
    }

    const user = await getUserFromContext(context.values);
    requireAnyPermission(user, req.connectionId);

    const details = getConnectionDetails(req.connectionId);

    const grants = await withConnection(details, async (sql) => {
      const rows = await sql`
        SELECT
          COALESCE(grantee, 'PUBLIC') as grantee,
          array_agg(privilege_type ORDER BY privilege_type) as privileges,
          grantor
        FROM information_schema.table_privileges
        WHERE table_schema = ${req.schema}
          AND table_name = ${req.table}
        GROUP BY grantee, grantor
        ORDER BY grantee
      `;
      return rows.map((r: { grantee: string; privileges: string[]; grantor: string }) => ({
        grantee: r.grantee,
        privileges: r.privileges,
        grantor: r.grantor,
      }));
    }, user?.email);

    return { grants };
  },

  async getMaterializedViews(req, context) {
    if (!req.connectionId) {
      throw new ConnectError("connection_id is required", Code.InvalidArgument);
    }
    if (!req.schema) {
      throw new ConnectError("schema is required", Code.InvalidArgument);
    }

    const user = await getUserFromContext(context.values);
    requireAnyPermission(user, req.connectionId);

    const details = getConnectionDetails(req.connectionId);

    const materializedViews = await withConnection(details, async (sql) => {
      const rows = await sql`
        SELECT matviewname as name
        FROM pg_matviews
        WHERE schemaname = ${req.schema}
        ORDER BY matviewname
      `;
      return rows.map((r: { name: string }) => ({
        name: r.name,
      }));
    }, user?.email);

    return { materializedViews };
  },

  async getFunctions(req, context) {
    if (!req.connectionId) {
      throw new ConnectError("connection_id is required", Code.InvalidArgument);
    }
    if (!req.schema) {
      throw new ConnectError("schema is required", Code.InvalidArgument);
    }

    const user = await getUserFromContext(context.values);
    requireAnyPermission(user, req.connectionId);

    const details = getConnectionDetails(req.connectionId);

    const functions = await withConnection(details, async (sql) => {
      const rows = await sql`
        SELECT
          p.proname as name,
          pg_get_function_result(p.oid) as return_type,
          pg_get_function_identity_arguments(p.oid) as arguments
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = ${req.schema}
          AND p.prokind = 'f'
          AND NOT EXISTS (
            SELECT 1 FROM pg_depend d
            WHERE d.objid = p.oid
              AND d.deptype = 'e'
          )
        ORDER BY p.proname
      `;
      return rows.map((r: { name: string; return_type: string; arguments: string }) => ({
        name: r.name,
        returnType: r.return_type,
        arguments: r.arguments,
      }));
    }, user?.email);

    return { functions };
  },

  async getProcedures(req, context) {
    if (!req.connectionId) {
      throw new ConnectError("connection_id is required", Code.InvalidArgument);
    }
    if (!req.schema) {
      throw new ConnectError("schema is required", Code.InvalidArgument);
    }

    const user = await getUserFromContext(context.values);
    requireAnyPermission(user, req.connectionId);

    const details = getConnectionDetails(req.connectionId);

    const procedures = await withConnection(details, async (sql) => {
      const rows = await sql`
        SELECT
          p.proname as name,
          pg_get_function_identity_arguments(p.oid) as arguments
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = ${req.schema}
          AND p.prokind = 'p'
          AND NOT EXISTS (
            SELECT 1 FROM pg_depend d
            WHERE d.objid = p.oid
              AND d.deptype = 'e'
          )
        ORDER BY p.proname
      `;
      return rows.map((r: { name: string; arguments: string }) => ({
        name: r.name,
        arguments: r.arguments,
      }));
    }, user?.email);

    return { procedures };
  },

  async getFunctionInfo(req, context) {
    if (!req.connectionId) {
      throw new ConnectError("connection_id is required", Code.InvalidArgument);
    }
    if (!req.schema) {
      throw new ConnectError("schema is required", Code.InvalidArgument);
    }
    if (!req.name) {
      throw new ConnectError("name is required", Code.InvalidArgument);
    }

    const user = await getUserFromContext(context.values);
    requireAnyPermission(user, req.connectionId);

    const details = getConnectionDetails(req.connectionId);

    const metadata = await withConnection(details, async (sql) => {
      // Get function/procedure metadata and definition
      // Filter by arguments if provided (for overloaded functions)
      const filterByArgs = req.arguments !== undefined && req.arguments !== '';
      const result = await sql`
        SELECT
          p.proname as name,
          CASE p.prokind WHEN 'f' THEN 'function' WHEN 'p' THEN 'procedure' ELSE 'unknown' END as kind,
          pg_get_userbyid(p.proowner) as owner,
          l.lanname as language,
          pg_get_function_result(p.oid) as return_type,
          pg_get_function_identity_arguments(p.oid) as arguments,
          pg_get_functiondef(p.oid) as definition,
          CASE p.provolatile WHEN 'i' THEN 'immutable' WHEN 's' THEN 'stable' ELSE 'volatile' END as volatility,
          obj_description(p.oid, 'pg_proc') as comment
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        JOIN pg_language l ON l.oid = p.prolang
        WHERE n.nspname = ${req.schema}
          AND p.proname = ${req.name}
          AND (NOT ${filterByArgs} OR pg_get_function_identity_arguments(p.oid) = ${req.arguments})
        LIMIT 1
      `;

      if (result.length === 0) {
        return {
          name: "",
          kind: "",
          owner: "",
          language: "",
          returnType: "",
          arguments: "",
          definition: "",
          volatility: "",
          comment: "",
        };
      }

      const row = result[0];
      return {
        name: (row.name as string) ?? "",
        kind: (row.kind as string) ?? "",
        owner: (row.owner as string) ?? "",
        language: (row.language as string) ?? "",
        returnType: (row.return_type as string) ?? "",
        arguments: (row.arguments as string) ?? "",
        definition: (row.definition as string) ?? "",
        volatility: (row.volatility as string) ?? "",
        comment: (row.comment as string) ?? "",
      };
    }, user?.email);

    return { metadata };
  },

  async getFunctionDependencies(req, context) {
    if (!req.connectionId) {
      throw new ConnectError("connection_id is required", Code.InvalidArgument);
    }
    if (!req.schema) {
      throw new ConnectError("schema is required", Code.InvalidArgument);
    }
    if (!req.name) {
      throw new ConnectError("name is required", Code.InvalidArgument);
    }

    const user = await getUserFromContext(context.values);
    requireAnyPermission(user, req.connectionId);

    const details = getConnectionDetails(req.connectionId);

    const dependencies = await withConnection(details, async (sql) => {
      const filterByArgs = req.arguments !== undefined && req.arguments !== '';

      // First get the function definition
      const funcResult = await sql`
        SELECT pg_get_functiondef(p.oid) as definition
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = ${req.schema}
          AND p.proname = ${req.name}
          AND (NOT ${filterByArgs} OR pg_get_function_identity_arguments(p.oid) = ${req.arguments})
        LIMIT 1
      `;

      if (funcResult.length === 0) {
        return [];
      }

      const definition = (funcResult[0].definition as string) || '';

      // Get all tables, views, materialized views, functions, procedures in the database
      // Then check which ones are referenced in the function body
      const objectsResult = await sql`
        SELECT
          n.nspname as schema,
          c.relname as name,
          CASE c.relkind
            WHEN 'r' THEN 'table'
            WHEN 'v' THEN 'view'
            WHEN 'm' THEN 'materialized_view'
          END as type,
          NULL as arguments
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'v', 'm')
          AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
        UNION ALL
        SELECT
          n.nspname as schema,
          p.proname as name,
          CASE p.prokind WHEN 'f' THEN 'function' WHEN 'p' THEN 'procedure' END as type,
          pg_get_function_identity_arguments(p.oid) as arguments
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.prokind IN ('f', 'p')
          AND n.nspname NOT IN ('pg_catalog', 'information_schema')
          AND NOT (n.nspname = ${req.schema} AND p.proname = ${req.name})
      `;

      // Check which objects are referenced in the function definition
      // Look for patterns like: schema.name, "schema"."name", or just name (for tables in search_path)
      const deps: Array<{ schema: string; name: string; type: string; arguments: string }> = [];
      for (const obj of objectsResult) {
        const schema = obj.schema as string;
        const name = obj.name as string;
        const type = obj.type as string;
        const args = (obj.arguments as string) || '';

        // Skip the function itself
        if (schema === req.schema && name === req.name) continue;

        // Check various reference patterns (case-insensitive)
        const patterns = [
          `${schema}.${name}`.toLowerCase(),           // schema.name
          `"${schema}"."${name}"`.toLowerCase(),       // "schema"."name"
          `${schema}."${name}"`.toLowerCase(),         // schema."name"
          `"${schema}".${name}`.toLowerCase(),         // "schema".name
        ];

        // For objects in public schema or same schema, also check unqualified name
        if (schema === 'public' || schema === req.schema) {
          patterns.push(name.toLowerCase());           // just name
          patterns.push(`"${name}"`.toLowerCase());    // "name"
        }

        // Check if any pattern is found in the definition
        // Use word boundary checking to avoid partial matches
        const found = patterns.some(pattern => {
          // Create regex with word boundaries
          const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const regex = new RegExp(`(?:^|[^a-z0-9_])${escaped}(?:[^a-z0-9_]|$)`, 'i');
          return regex.test(definition);
        });

        if (found) {
          deps.push({ schema, name, type, arguments: args });
        }
      }

      // Sort by type, schema, name
      deps.sort((a, b) => {
        if (a.type !== b.type) return a.type.localeCompare(b.type);
        if (a.schema !== b.schema) return a.schema.localeCompare(b.schema);
        return a.name.localeCompare(b.name);
      });

      return deps;
    }, user?.email);

    return { dependencies };
  },

  async getActiveSessions(req, context) {
    if (!req.connectionId) {
      throw new ConnectError("connection_id is required", Code.InvalidArgument);
    }

    const user = await getUserFromContext(context.values);
    requireAnyPermission(user, req.connectionId);

    const details = getConnectionDetails(req.connectionId);
    const isAdmin = user ? hasPermission(user.email, req.connectionId, 'admin') : false;
    const userAppName = user ? formatAppName(user.email) : null;

    try {
      const sessions = await withConnection(details, async (sql) => {
        const rows = await sql`
          SELECT
            pid,
            usename,
            datname,
            application_name,
            client_addr::text,
            state,
            query,
            query_start::text,
            state_change::text
          FROM pg_stat_activity
          WHERE datname = ${details.database}
            AND pid != pg_backend_pid()
            AND (${isAdmin} OR application_name = ${userAppName})
          ORDER BY query_start DESC NULLS LAST
        `;
        return rows.map((r: {
          pid: number;
          usename: string | null;
          datname: string;
          application_name: string | null;
          client_addr: string | null;
          state: string | null;
          query: string | null;
          query_start: string | null;
          state_change: string | null;
        }) => ({
          pid: r.pid,
          usename: r.usename ?? "",
          datname: r.datname,
          applicationName: r.application_name ?? "",
          clientAddr: r.client_addr ?? "",
          state: r.state ?? "",
          query: r.query ?? "",
          queryStart: r.query_start ?? "",
          stateChange: r.state_change ?? "",
        }));
      }, user?.email);

      return { sessions, error: "" };
    } catch (err) {
      return {
        sessions: [],
        error: err instanceof Error ? err.message : "Failed to get active sessions",
      };
    }
  },

  async terminateSession(req, context) {
    if (!req.connectionId) {
      throw new ConnectError("connection_id is required", Code.InvalidArgument);
    }
    if (!req.pid) {
      throw new ConnectError("pid is required", Code.InvalidArgument);
    }

    const user = await getUserFromContext(context.values);
    requirePermission(user, req.connectionId, 'admin', 'terminate session');

    const details = getConnectionDetails(req.connectionId);

    try {
      const result = await withConnection(details, async (sql) => {
        const rows = await sql`SELECT pg_terminate_backend(${req.pid}) as success`;
        return rows[0]?.success as boolean;
      }, user?.email);

      return { success: result ?? false, error: "" };
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : "Failed to terminate session",
      };
    }
  },

  async getAuditLogEntries(req, context) {
    if (!req.connectionId) {
      throw new ConnectError("connection_id is required", Code.InvalidArgument);
    }

    const user = await getUserFromContext(context.values);
    requirePermission(user, req.connectionId, 'admin', 'view audit log');
    getConnectionDetails(req.connectionId);

    const limit = req.limit > 0 ? Math.min(req.limit, AUDIT_LOG_FETCH_LIMIT) : AUDIT_LOG_DEFAULT_LIMIT;
    const entries = listAuditEvents(req.connectionId, limit).map(toAuditLogEntry);

    return { entries };
  },

  async getSystemAuditLogEntries(req, context) {
    // System-level audit (auth.login/logout) is instance-wide, not connection-scoped,
    // so it is gated on the instance owner rather than per-connection admin — this avoids
    // leaking everyone's login/IP activity to an admin of a single connection.
    const user = await getUserFromContext(context.values);
    if (!user) {
      throw new ConnectError("Authentication required", Code.Unauthenticated);
    }
    if (!isOwner(user.email)) {
      throw new ConnectError("Permission denied: viewing the system audit log requires instance owner", Code.PermissionDenied);
    }

    const limit = req.limit > 0 ? Math.min(req.limit, AUDIT_LOG_FETCH_LIMIT) : AUDIT_LOG_DEFAULT_LIMIT;
    const entries = listSystemAuditEvents(limit).map(toAuditLogEntry);

    return { entries };
  },

  async auditExport(req, context) {
    if (!req.connectionId) {
      throw new ConnectError("connection_id is required", Code.InvalidArgument);
    }

    const user = await getUserFromContext(context.values);
    if (!user) {
      throw new ConnectError('Authentication required', Code.Unauthenticated);
    }

    const conn = getConnectionById(req.connectionId);
    if (!conn) {
      throw new ConnectError("Connection not found", Code.NotFound);
    }

    auditExport(user.email, req.connectionId, conn.database, req.sql, req.rowCount, req.format);

    return {};
  },

  // Desktop app only (SPEC-data-export.md): the backend writes the file the app's Save
  // dialog chose, named here by a one-time token.
  async *exportToFile(req, context) {
    const registry = getExportFileRegistry();
    if (!registry) {
      throw new ConnectError("Exporting to a file is only available in the desktop app", Code.FailedPrecondition);
    }
    if (!req.connectionId) {
      throw new ConnectError("connection_id is required", Code.InvalidArgument);
    }
    const format = req.format as ExportFormat;
    if (!EXPORT_FILE_FORMATS.includes(format)) {
      throw new ConnectError(`Unknown export format: ${req.format}`, Code.InvalidArgument);
    }

    const user = await getUserFromContext(context.values);
    if (!user) {
      throw new ConnectError('Authentication required', Code.Unauthenticated);
    }

    let source: ExportSource;
    let permissions: Set<Permission>;
    if (req.source.case === 'table') {
      const { schema, table } = req.source.value;
      if (!schema || !table) {
        throw new ConnectError("schema and table are required", Code.InvalidArgument);
      }
      source = { kind: 'table', schema, table };
      permissions = new Set<Permission>(['read', 'export']);
    } else if (req.source.case === 'query') {
      const { sql, searchPath } = req.source.value;
      if (format === 'sql') {
        throw new ConnectError("A query can't be exported as SQL INSERT statements; choose another format", Code.InvalidArgument);
      }
      if (!(await isSingleSelect(sql))) {
        throw new ConnectError("Only a single SELECT can be exported to a file", Code.InvalidArgument);
      }
      const analysis = await detectRequiredPermissions(sql);
      source = { kind: 'query', sql, searchPath };
      permissions = new Set<Permission>([...analysis.permissions, 'export']);
    } else {
      throw new ConnectError("source is required", Code.InvalidArgument);
    }
    requirePermissions(user, req.connectionId, permissions, 'export to a file');
    const details = getConnectionDetails(req.connectionId);

    const filePath = registry.take(req.fileToken);
    if (!filePath) {
      throw new ConnectError("The file chosen for this export is no longer available; export again and choose the file", Code.NotFound);
    }

    // The export runs on its own; this loop wakes on its progress and on its end.
    const progress = { rows: 0 };
    let wake: (() => void) | undefined;
    let settled = false;
    const run = exportToFile({
      details, appUser: user.email, source, format, filePath, signal: context.signal, progress,
      onProgress: () => wake?.(),
    }).finally(() => {
      settled = true;
      wake?.();
    });
    run.catch(() => {});

    try {
      let reported = 0;
      while (!settled) {
        await new Promise<void>((resolve) => { wake = resolve; });
        wake = undefined;
        if (!settled && progress.rows !== reported) {
          reported = progress.rows;
          yield { rows: BigInt(reported) };
        }
      }
      const result = await run;
      yield { rows: BigInt(result.rows), done: true, fileName: path.basename(filePath), cellsCut: result.cellsCut };
    } catch (err) {
      if (err instanceof ExportCancelledError || context.signal.aborted) {
        throw new ConnectError("The export was cancelled", Code.Canceled);
      }
      if (err instanceof ExcelRowLimitError) throw new ConnectError(err.message, Code.ResourceExhausted);
      if (err instanceof ConnectError) throw err;
      throw new ConnectError(err instanceof Error ? err.message : String(err), Code.Unknown);
    } finally {
      // Wait for the export to stop (a closed stream returns here early) before recording it.
      await run.catch(() => {});
      auditExport(user.email, req.connectionId, details.database, sourceSql(source), progress.rows, format);
    }
  },

  // Desktop app only (SPEC-data-import.md): the backend reads the file the app's Open dialog
  // chose, named here by a token. The preview may read it any number of times.
  async previewImportFile(req, context) {
    const registry = getImportFileRegistry();
    if (!registry) {
      throw new ConnectError(IMPORT_DESKTOP_ONLY, Code.FailedPrecondition);
    }
    if (!req.connectionId) {
      throw new ConnectError("connection_id is required", Code.InvalidArgument);
    }
    const options = importOptions(req.options);

    const user = await getUserFromContext(context.values);
    if (!user) {
      throw new ConnectError('Authentication required', Code.Unauthenticated);
    }
    requirePermissions(user, req.connectionId, new Set<Permission>(['write']), 'import from a file');

    const filePath = registry.peek(req.fileToken);
    if (!filePath) {
      throw new ConnectError(IMPORT_FILE_GONE, Code.NotFound);
    }
    try {
      const preview = await previewImport(filePath, options);
      return {
        columns: preview.columns,
        rows: preview.rows.map((values) => ({ values: values.map((text) => ({ text: text ?? undefined })) })),
        sheets: preview.sheets,
        delimiter: preview.delimiter ?? '',
      };
    } catch (err) {
      throw importError(err);
    }
  },

  // The import takes the token, so it runs once; it loads the file in one transaction.
  async *importFromFile(req, context) {
    const registry = getImportFileRegistry();
    if (!registry) {
      throw new ConnectError(IMPORT_DESKTOP_ONLY, Code.FailedPrecondition);
    }
    if (!req.connectionId) {
      throw new ConnectError("connection_id is required", Code.InvalidArgument);
    }
    if (!req.schema || !req.table) {
      throw new ConnectError("schema and table are required", Code.InvalidArgument);
    }
    const options = importOptions(req.options);
    const mode = (req.createTable ? 'append' : req.mode) as ImportMode;
    if (!['append', 'replace', 'upsert'].includes(mode)) {
      throw new ConnectError(`Unknown import mode: ${req.mode}`, Code.InvalidArgument);
    }

    const user = await getUserFromContext(context.values);
    if (!user) {
      throw new ConnectError('Authentication required', Code.Unauthenticated);
    }
    requirePermissions(user, req.connectionId, new Set<Permission>(req.createTable ? ['write', 'ddl'] : ['write']), 'import from a file');
    const details = getConnectionDetails(req.connectionId);

    const filePath = registry.take(req.fileToken);
    if (!filePath) {
      throw new ConnectError(IMPORT_FILE_GONE, Code.NotFound);
    }

    // The import runs on its own; this loop wakes on its progress and on its end.
    const progress = { rows: 0 };
    let wake: (() => void) | undefined;
    let settled = false;
    const run = importFile({
      details, appUser: user.email, filePath, options,
      target: { schema: req.schema, table: req.table, create: req.createTable },
      mode,
      columns: req.columns.map((column) => ({ name: column.name, fileColumn: column.fileColumn, type: column.type })),
      signal: context.signal, progress,
      onProgress: () => wake?.(),
    }).finally(() => {
      settled = true;
      wake?.();
    });
    run.catch(() => {});

    try {
      let reported = 0;
      while (!settled) {
        await new Promise<void>((resolve) => { wake = resolve; });
        wake = undefined;
        if (!settled && progress.rows !== reported) {
          reported = progress.rows;
          yield { rows: BigInt(reported) };
        }
      }
      const result = await run;
      yield { rows: BigInt(result.rows), done: true };
    } catch (err) {
      if (err instanceof ImportCancelledError || context.signal.aborted) {
        throw new ConnectError("The import was cancelled", Code.Canceled);
      }
      throw importError(err);
    } finally {
      // Wait for the import to stop (a closed stream returns here early) before recording it.
      const end = await run.then(
        () => ({ outcome: 'completed' as const }),
        (err: unknown) => err instanceof ImportCancelledError
          ? { outcome: 'cancelled' as const }
          : { outcome: 'failed' as const, error: err instanceof Error ? err.message : String(err) },
      );
      auditImport(user.email, req.connectionId, details.database, {
        table: `${req.schema}.${req.table}`,
        mode: req.createTable ? 'create' : mode,
        format: options.format,
        file: path.basename(filePath),
        row_count: progress.rows,
        ...end,
      });
    }
  },

  // Desktop app only (SPEC-sql-files.md): pg_dump writes the file the app's Save dialog
  // chose, named here by a one-time token, as for ExportToFile.
  async *dumpToFile(req, context) {
    const registry = getExportFileRegistry();
    if (!registry) {
      throw new ConnectError("Dumping to a file is only available in the desktop app", Code.FailedPrecondition);
    }
    if (!req.connectionId) {
      throw new ConnectError("connection_id is required", Code.InvalidArgument);
    }
    let scope: DumpScope;
    if (req.scope === 'database') {
      scope = { kind: 'database' };
    } else if (req.scope === 'schema' && req.schema) {
      scope = { kind: 'schema', schema: req.schema };
    } else if (req.scope === 'table' && req.schema && req.table) {
      scope = { kind: 'table', schema: req.schema, table: req.table };
    } else {
      throw new ConnectError("scope must be database, schema (with its name) or table (with its schema and name)", Code.InvalidArgument);
    }
    const content = req.content as DumpContent;
    if (!DUMP_CONTENTS.includes(content)) {
      throw new ConnectError(`Unknown dump content: ${req.content}`, Code.InvalidArgument);
    }
    if (req.clean && content === 'data') {
      throw new ConnectError("Clean can't be used with Data Only", Code.InvalidArgument);
    }

    const user = await getUserFromContext(context.values);
    if (!user) {
      throw new ConnectError('Authentication required', Code.Unauthenticated);
    }
    requirePermissions(user, req.connectionId, new Set<Permission>(['read', 'export']), 'dump to a file');
    const details = getConnectionDetails(req.connectionId);

    const filePath = registry.take(req.fileToken);
    if (!filePath) {
      throw new ConnectError("The file chosen for this dump is no longer available; dump again and choose the file", Code.NotFound);
    }

    // The dump runs on its own; this loop wakes on its progress and on its end.
    let current = '';
    let wake: (() => void) | undefined;
    let settled = false;
    const run = dumpToFile({
      details, appUser: user.email, filePath, scope, content,
      ownersAndPrivileges: req.ownersAndPrivileges, clean: req.clean, inserts: req.inserts,
      signal: context.signal,
      onProgress: (object) => {
        current = object;
        wake?.();
      },
      pgDump: { bundledPath: getBundledPgDump(), settingsPath: getPgDumpPath() },
    }).finally(() => {
      settled = true;
      wake?.();
    });
    run.catch(() => {});

    try {
      let reported = '';
      while (!settled) {
        await new Promise<void>((resolve) => { wake = resolve; });
        wake = undefined;
        if (!settled && current !== reported) {
          reported = current;
          yield { current };
        }
      }
      const result = await run;
      yield { done: true, fileName: path.basename(filePath), size: BigInt(result.size) };
    } catch (err) {
      if (err instanceof DumpCancelledError || context.signal.aborted) {
        throw new ConnectError("The dump was cancelled", Code.Canceled);
      }
      if (err instanceof PgDumpNotFoundError) throw new ConnectError(err.message, Code.FailedPrecondition);
      if (err instanceof ConnectError) throw err;
      throw new ConnectError(err instanceof Error ? err.message : String(err), Code.Unknown);
    } finally {
      // Wait for pg_dump to stop (a closed stream returns here early) before recording it.
      const end = await run.then(
        (result) => ({ outcome: 'completed' as const, size: result.size }),
        (err: unknown) => err instanceof DumpCancelledError
          ? { outcome: 'cancelled' as const, size: 0 }
          : { outcome: 'failed' as const, size: 0, error: err instanceof Error ? err.message : String(err) },
      );
      auditDump(user.email, req.connectionId, details.database, {
        scope: scope.kind,
        object: scope.kind === 'database' ? details.database : scope.kind === 'schema' ? scope.schema : `${scope.schema}.${scope.table}`,
        content,
        file: path.basename(filePath),
        ...end,
      });
    }
  },
  // Desktop app only (SPEC-sql-files.md): runs the SQL file the app's Open dialog chose, named
  // here by a token the run uses up. Each statement needs the permissions the parser finds in
  // it, checked before it runs; the run is audited once (sql.file).
  async *runSqlFile(req, context) {
    const registry = getSqlFileRegistry();
    if (!registry) {
      throw new ConnectError("Running a SQL file is only available in the desktop app", Code.FailedPrecondition);
    }
    if (!req.connectionId) {
      throw new ConnectError("connection_id is required", Code.InvalidArgument);
    }
    const mode = req.mode as RunMode;
    if (!RUN_MODES.includes(mode)) {
      throw new ConnectError(`Unknown run mode: ${req.mode}`, Code.InvalidArgument);
    }

    const user = await getUserFromContext(context.values);
    if (!user) {
      throw new ConnectError('Authentication required', Code.Unauthenticated);
    }
    const details = getConnectionDetails(req.connectionId);

    const filePath = registry.take(req.fileToken);
    if (!filePath) {
      throw new ConnectError("The file chosen for this run is no longer available; choose the file again", Code.NotFound);
    }

    // The run goes on its own; this loop wakes on its progress and on its end.
    const progress = { statements: 0, failed: 0, bytesRead: 0, line: 0 };
    let wake: (() => void) | undefined;
    let settled = false;
    const run = runSqlFile({
      details, appUser: user.email, filePath, mode, continueOnError: req.continueOnError, searchPath: req.searchPath,
      signal: context.signal, progress,
      onProgress: () => wake?.(),
      checkPermissions: (permissions, line) => requirePermissions(user, req.connectionId, permissions, `run a SQL file (line ${line})`),
    }).finally(() => {
      settled = true;
      wake?.();
    });
    run.catch(() => {});
    const counts = () => ({
      statements: BigInt(progress.statements), failed: BigInt(progress.failed), bytesRead: BigInt(progress.bytesRead), line: progress.line,
    });

    try {
      while (!settled) {
        await new Promise<void>((resolve) => { wake = resolve; });
        wake = undefined;
        if (!settled) yield counts();
      }
      const result = await run;
      yield { ...counts(), done: true, outcome: result.outcome, errors: result.errors, skipped: result.skipped };
    } catch (err) {
      if (err instanceof RunCancelledError || context.signal.aborted) {
        throw new ConnectError("The run was cancelled", Code.Canceled);
      }
      if (err instanceof ConnectError) throw err;
      throw new ConnectError(err instanceof Error ? err.message : String(err), Code.Unknown);
    } finally {
      // Wait for the run to stop (a closed stream returns here early) before recording it.
      const end = await run.then(
        (result) => ({ outcome: result.outcome, error: result.errors[0]?.message }),
        (err: unknown) => err instanceof RunCancelledError
          ? { outcome: 'cancelled' as const }
          : { outcome: 'failed' as const, error: err instanceof ConnectError ? err.rawMessage : err instanceof Error ? err.message : String(err) },
      );
      auditSqlFile(user.email, req.connectionId, details.database, {
        file: path.basename(filePath), mode, statements: progress.statements, failed: progress.failed, ...end,
      });
    }
  },

  async *fetchResultRows(req, context) {
    if (!req.connectionId) {
      throw new ConnectError("connection_id is required", Code.InvalidArgument);
    }
    if (!req.resultId) {
      throw new ConnectError("result_id is required", Code.InvalidArgument);
    }
    const user = await getUserFromContext(context.values);
    requirePermission(user, req.connectionId, 'read', 'fetch result rows');

    // Not audited: the query that made the result was (ExecuteSQL).
    let page: ReturnType<typeof resultStore.rows>;
    try {
      page = resultStore.rows(req.resultId, user!.email, req.connectionId, {
        offset: req.offset,
        limit: req.limit,
        sortColumn: req.sortColumn,
        sortDescending: req.sortDescending,
        filter: req.filter,
      });
    } catch (err) {
      throw new ConnectError(err instanceof Error ? err.message : String(err), Code.InvalidArgument);
    }
    if (!page) {
      throw new ConnectError(RESULT_GONE_MESSAGE, Code.NotFound);
    }

    let sent = 0;
    for (const batch of rowBatches(page.rows)) {
      yield { rows: batch, rowIndexes: page.indexes.slice(sent, sent + batch.length), matchingRows: page.matchingRows };
      sent += batch.length;
    }
  },

  async releaseResult(req, context) {
    if (!req.connectionId) {
      throw new ConnectError("connection_id is required", Code.InvalidArgument);
    }
    if (!req.resultId) {
      throw new ConnectError("result_id is required", Code.InvalidArgument);
    }
    const user = await getUserFromContext(context.values);
    if (!user) {
      throw new ConnectError('Authentication required', Code.Unauthenticated);
    }
    resultStore.release(req.resultId, user.email, req.connectionId);
    return {};
  },

  // Data migration (SPEC-data-migration.md): a connection's tables, for the dialog to choose
  // from (the source) and to mark what exists (the target).
  async listMigrationTables(req, context) {
    if (isDemoMode()) {
      throw new ConnectError(MIGRATION_NOT_IN_DEMO, Code.FailedPrecondition);
    }
    if (!req.connectionId) {
      throw new ConnectError("connection_id is required", Code.InvalidArgument);
    }
    const user = await getUserFromContext(context.values);
    requireAnyPermission(user, req.connectionId);
    const details = getConnectionDetails(req.connectionId);
    const tables = await withConnection(details, (sql) => listMigrationTables(sql, req.schemas), user?.email);
    return { tables: tables.map((t) => ({ schema: t.schema, name: t.name, kind: t.kind, estimatedRows: t.estimatedRows ?? undefined })) };
  },

  // Only reads. A permission missing on the target is one of the plan's problems.
  async planMigration(req, context) {
    const { user, request, source, target } = await migrationSides(req, context);
    try {
      const plan = await previewMigration({
        source, target, appUser: user.email, request, targetPermissions: getUserPermissions(user.email, req.targetConnectionId),
      });
      return planResponse(plan);
    } catch (err) {
      throw migrationError(err, context.signal);
    }
  },

  // Plans again, then copies in one target transaction; audited on both connections.
  async *migrateData(req, context) {
    const { user, request, source, target } = await migrationSides(req, context);
    const needsDdl = request.copyStructure || request.tables.some((t) => t.action === 'recreate');
    requirePermissions(user, req.targetConnectionId, new Set<Permission>(needsDdl ? ['write', 'ddl'] : ['write']),
      `migrating data into ${connectionLabel(req.targetConnectionId)}`);

    // The run goes on its own; this loop wakes on its progress and on its end.
    const progress = newProgress();
    let wake: (() => void) | undefined;
    let settled = false;
    const run = migrate({
      source, target, appUser: user.email, request, signal: context.signal, progress,
      onProgress: () => wake?.(),
    }).finally(() => {
      settled = true;
      wake?.();
    });
    run.catch(() => {});

    try {
      let sent = 0;
      let reported = '';
      while (!settled) {
        await new Promise<void>((resolve) => { wake = resolve; });
        wake = undefined;
        const now = `${progress.table}/${progress.rows}/${progress.results.length}`;
        if (settled || now === reported) continue;
        reported = now;
        const results = progress.results.slice(sent);
        sent += results.length;
        yield {
          table: progress.table, tables: progress.tables, current: progress.current,
          rows: BigInt(progress.rows), totalRows: BigInt(progress.totalRows), results: results.map(tableResultMessage),
        };
      }
      const result = await run;
      yield {
        done: true, table: progress.table, tables: progress.tables, totalRows: BigInt(result.rows),
        results: result.tables.map(tableResultMessage), foreignKeys: result.foreignKeys.map(foreignKeyMessage), failed: result.failed,
      };
    } catch (err) {
      throw migrationError(err, context.signal);
    } finally {
      // Wait for the run to stop (a closed stream returns here early) before recording it.
      const end = await run.then(
        (result) => ({ outcome: 'completed' as const, tables: result.tables.map((t) => migratedTable(t, 'completed')), row_count: result.rows }),
        (err: unknown) => ({
          ...(err instanceof MigrationCancelledError || context.signal.aborted
            ? { outcome: 'cancelled' as const }
            : { outcome: 'failed' as const, error: err instanceof Error ? err.message : String(err) }),
          tables: progress.results.map((t) => migratedTable(t, 'rolled back')),
          row_count: 0,
        }),
      );
      auditMigration(user.email, {
        source: { connection: req.sourceConnectionId, database: source.database },
        target: { connection: req.targetConnectionId, database: target.database },
      }, end);
    }
  },
};

const IMPORT_DESKTOP_ONLY = "Importing a file is only available in the desktop app";
const IMPORT_FILE_GONE = "The file chosen for this import is no longer available; choose the file again";

function importOptions(options: ImportFileOptionsMessage | undefined): ImportOptions {
  const format = options?.format as ImportFormat;
  if (!IMPORT_FORMATS.includes(format)) {
    throw new ConnectError(`Unknown import format: ${options?.format ?? ''}`, Code.InvalidArgument);
  }
  const delimiter = options?.delimiter ?? '';
  if (delimiter.length > 1 || ['"', '\r', '\n'].includes(delimiter)) {
    throw new ConnectError("The delimiter must be one character, not a quote or a line break", Code.InvalidArgument);
  }
  return { format, header: options?.header ?? false, delimiter: delimiter || undefined, sheet: options?.sheet || undefined };
}

// A problem with the file, or a value Postgres refused, is shown as it is.
function importError(err: unknown): ConnectError {
  if (err instanceof ConnectError) return err;
  if (err instanceof ImportFileError) return new ConnectError(err.message, Code.InvalidArgument);
  return new ConnectError(err instanceof Error ? err.message : String(err), Code.Unknown);
}

// ---- Data migration

const MIGRATION_NOT_IN_DEMO = "Data migration isn't available in the demo";
const MIGRATION_ACTIONS: ExistingAction[] = ['skip', 'append', 'replace', 'recreate'];

const connectionLabel = (id: string) => getConnectionById(id)?.name ?? id;

// The request, checked, with both connections; refused without read and export on the source.
async function migrationSides(req: MigrationRequestMessage, context: HandlerContext) {
  if (isDemoMode()) {
    throw new ConnectError(MIGRATION_NOT_IN_DEMO, Code.FailedPrecondition);
  }
  if (!req.sourceConnectionId || !req.targetConnectionId) {
    throw new ConnectError("source_connection_id and target_connection_id are required", Code.InvalidArgument);
  }
  const unknown = req.tables.find((t) => !MIGRATION_ACTIONS.includes(t.action as ExistingAction));
  if (unknown) {
    throw new ConnectError(`Unknown action for ${unknown.schema}.${unknown.name}: ${unknown.action}`, Code.InvalidArgument);
  }
  const user = await getUserFromContext(context.values);
  if (!user) {
    throw new ConnectError('Authentication required', Code.Unauthenticated);
  }
  requireAnyPermission(user, req.targetConnectionId);
  requirePermissions(user, req.sourceConnectionId, new Set<Permission>(['read', 'export']), `migrating data from ${connectionLabel(req.sourceConnectionId)}`);
  const request: MigrationRequest = {
    schemaMap: req.schemaMap.map((m) => ({ source: m.source, target: m.target })),
    tables: req.tables.map((t) => ({ schema: t.schema, name: t.name, action: t.action as ExistingAction })),
    copyStructure: req.copyStructure,
    copyData: req.copyData,
    continueOnError: req.continueOnError,
  };
  return { user, request, source: getConnectionDetails(req.sourceConnectionId), target: getConnectionDetails(req.targetConnectionId) };
}

function planResponse(plan: MigrationPlan) {
  return {
    tables: plan.tables.map((t) => ({
      schema: t.schema, name: t.name, targetSchema: t.targetSchema, action: t.action, exists: t.exists,
      skipReason: t.skipReason ?? '', createSql: t.createSql ?? '', problems: t.problems, warnings: t.warnings,
    })),
    schemas: plan.schemas,
    types: plan.types,
    sequences: plan.sequences,
    foreignKeys: plan.foreignKeys.map((fk) => foreignKeyMessage({
      table: `${plan.tables[fk.table].schema}.${plan.tables[fk.table].name}`, name: fk.name, references: fk.references, made: fk.made, reason: fk.reason,
    })),
    notCopied: plan.notCopied,
    problems: plan.problems,
    warnings: plan.warnings,
  };
}

const foreignKeyMessage = (fk: ForeignKeyResult) => ({ table: fk.table, name: fk.name, references: fk.references, made: fk.made, reason: fk.reason ?? '' });

const tableResultMessage = (t: TableResult) => ({
  schema: t.schema, name: t.name, targetSchema: t.targetSchema, action: t.action, rows: BigInt(t.rows), ms: BigInt(t.ms),
  error: t.error ?? '', skipReason: t.skipReason ?? '',
});

function migratedTable(t: TableResult, done: 'completed' | 'rolled back'): MigratedTable {
  return {
    table: `${t.schema}.${t.name}`,
    target: `${t.targetSchema}.${t.name}`,
    action: t.action,
    rows: done === 'completed' && !t.error ? t.rows : 0,
    outcome: t.action === 'skip' ? 'skipped' : t.error ? 'failed' : done,
    ...(t.error && { error: t.error }),
  };
}

function migrationError(err: unknown, signal: AbortSignal): ConnectError {
  if (err instanceof MigrationCancelledError || signal.aborted) return new ConnectError("The migration was cancelled; nothing was changed", Code.Canceled);
  if (err instanceof MigrationPlanError) return new ConnectError(err.message, Code.FailedPrecondition);
  if (err instanceof ConnectError) return err;
  return new ConnectError(err instanceof Error ? err.message : String(err), Code.Unknown);
}
