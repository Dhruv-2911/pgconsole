// Test databases for the data-migration tests (tests/migration-*.test.ts).
// - PGlite: one PGlite instance per server, each on its own socket, since one PGlite socket
//   serves one client at a time and a migration holds two (source and target).
// - Scratch clusters of the installed PostgreSQL 16 and 19 (tests/pg-cluster.ts), for
//   same-database runs, versions, pg_dump and concurrency. Suites skip a version that isn't
//   installed: describe.skipIf(!MAJORS.includes(16)).
import { execFile } from 'child_process'
import { readFile } from 'fs/promises'
import path from 'path'
import { promisify } from 'util'
import postgres from 'postgres'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { installedMajors } from './pg-cluster'
import type { ConnectionDetails } from '../server/lib/db'

export { startCluster, type ScratchCluster } from './pg-cluster'

const run = promisify(execFile)

// The versions the tests use, of those installed.
export const MAJORS = [16, 19].filter((major) => installedMajors().includes(major))

export interface TestServer {
  host: string
  port: number
  user: string
  stop(): Promise<void>
}

export interface Side {
  server: TestServer
  database: string
}

export async function startPglite(): Promise<TestServer> {
  const db = await PGlite.create({ debug: 0 })
  const server = new PGLiteSocketServer({ db, port: 0 })
  const port = await new Promise<number>((resolve, reject) => {
    server.addEventListener('listening', (event) => resolve((event as CustomEvent).detail.port))
    server.addEventListener('error', (event) => reject(new Error(`PGlite didn't start: ${event}`)))
    void server.start()
  })
  return {
    host: '127.0.0.1',
    port,
    user: 'postgres',
    async stop() {
      await server.stop()
      await db.close()
    },
  }
}

export function connect(server: TestServer, database: string): postgres.Sql {
  return postgres({ host: server.host, port: server.port, user: server.user, database, ssl: false, max: 1, onnotice: () => {} })
}

export const details = (server: TestServer, database: string): ConnectionDetails =>
  ({ host: server.host, port: server.port, database, username: server.user, password: undefined, sslMode: 'disable' })

export async function withDb<T>(server: TestServer, database: string, fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = connect(server, database)
  try {
    return await fn(sql)
  } finally {
    await sql.end()
  }
}

// Every row's text, sorted; the session settings make the text the same on every server.
export const rowsOf = (server: TestServer, database: string, table: string) => withDb(server, database, async (sql) => {
  await sql.unsafe("SET TimeZone = 'UTC'; SET DateStyle = ISO; SET IntervalStyle = postgres; SET extra_float_digits = 3")
  return (await sql.unsafe(`SELECT t::text AS row FROM ${table} t ORDER BY t::text COLLATE "C"`)).map((r) => r.row as string)
})

export const createDatabase = (server: TestServer, name: string) =>
  withDb(server, 'postgres', (sql) => sql.unsafe(`CREATE DATABASE "${name}"`))

export type FixturePart = 'base' | 'pg18' | 'clusters'

const FIXTURE_FILES: Record<FixturePart, string> = {
  base: 'migration-fixture.sql',
  pg18: 'migration-fixture-pg18.sql',
  clusters: 'migration-fixture-clusters.sql',
}

export async function loadFixture(server: TestServer, database: string, parts: FixturePart[]): Promise<void> {
  for (const part of parts) {
    const text = await readFile(path.join(__dirname, FIXTURE_FILES[part]), 'utf8')
    await withDb(server, database, (sql) => sql.unsafe(text))
  }
}

// `pg_dump --schema-only` of some schemas with the given pg_dump, without the session set-up
// lines that differ between servers (the header's versions, SET and \restrict).
export async function pgDump(binDir: string, server: TestServer, database: string, schemas: string[]): Promise<string> {
  const { stdout } = await run(path.join(binDir, 'pg_dump'), [
    '--schema-only', '--no-owner', '--no-privileges', '--restrict-key=test',
    '-h', server.host, '-p', String(server.port), '-U', server.user, '-d', database,
    ...schemas.flatMap((schema) => ['-n', schema]),
  ], { maxBuffer: 64 * 1024 * 1024 })
  return stdout.split('\n')
    .filter((line) => !line.startsWith('-- Dumped ') && !line.startsWith('SET ') && !line.startsWith('SELECT pg_catalog.set_config'))
    .join('\n')
}

// Whether a postgres process still runs from a folder (a stopped cluster leaves none).
export async function processesIn(dir: string): Promise<string[]> {
  const { stdout } = await run('ps', ['-eo', 'args'])
  return stdout.split('\n').filter((line) => line.includes(dir))
}

// Nothing in app_copy points at app: no relation, type, constraint or default of the copy
// depends on an object of the source schema (criterion 3).
export async function dependsOnlyOnItself(side: Side, copySchema: string, sourceSchema = 'app') {
  const outside = await withDb(side.server, side.database, (sql) => sql.unsafe(`
    WITH copy AS (
      SELECT 'pg_class'::regclass AS classid, c.oid AS objid FROM pg_class c WHERE c.relnamespace = $1::text::regnamespace
      UNION ALL SELECT 'pg_type'::regclass, t.oid FROM pg_type t WHERE t.typnamespace = $1::text::regnamespace
      UNION ALL SELECT 'pg_constraint'::regclass, c.oid FROM pg_constraint c WHERE c.connamespace = $1::text::regnamespace
      UNION ALL SELECT 'pg_attrdef'::regclass, d.oid FROM pg_attrdef d JOIN pg_class c ON c.oid = d.adrelid WHERE c.relnamespace = $1::text::regnamespace
    ),
    refs AS (
      SELECT d.*, CASE d.refclassid
        WHEN 'pg_class'::regclass THEN (SELECT relnamespace FROM pg_class WHERE oid = d.refobjid)
        WHEN 'pg_type'::regclass THEN (SELECT typnamespace FROM pg_type WHERE oid = d.refobjid)
        WHEN 'pg_proc'::regclass THEN (SELECT pronamespace FROM pg_proc WHERE oid = d.refobjid)
        WHEN 'pg_collation'::regclass THEN (SELECT collnamespace FROM pg_collation WHERE oid = d.refobjid)
        WHEN 'pg_operator'::regclass THEN (SELECT oprnamespace FROM pg_operator WHERE oid = d.refobjid)
        WHEN 'pg_opclass'::regclass THEN (SELECT opcnamespace FROM pg_opclass WHERE oid = d.refobjid)
        WHEN 'pg_namespace'::regclass THEN d.refobjid
      END AS refnamespace
      FROM pg_depend d JOIN copy ON copy.classid = d.classid AND copy.objid = d.objid
    )
    SELECT pg_describe_object(classid, objid, objsubid) AS object, pg_describe_object(refclassid, refobjid, refobjsubid) AS ref
    FROM refs WHERE refnamespace = $2::text::regnamespace
    UNION ALL
    SELECT conname, confrelid::regclass::text FROM pg_constraint
    WHERE connamespace = $1::text::regnamespace AND contype = 'f' AND (SELECT relnamespace FROM pg_class WHERE oid = confrelid) = $2::text::regnamespace`,
  [copySchema, sourceSchema]))
  if (outside.length > 0) throw new Error(`${copySchema} depends on ${sourceSchema}: ${JSON.stringify(outside)}`)
  // and it does depend on its own objects (the check above finds references at all)
  const own = await withDb(side.server, side.database, async (sql) => (await sql.unsafe(`
    SELECT count(*)::int AS n FROM pg_depend d JOIN pg_attrdef a ON d.classid = 'pg_attrdef'::regclass AND a.oid = d.objid
    JOIN pg_class s ON d.refclassid = 'pg_class'::regclass AND s.oid = d.refobjid AND s.relkind = 'S'
    WHERE s.relnamespace = $1::text::regnamespace`, [copySchema]))[0].n as number)
  if (own === 0) throw new Error(`${copySchema} has no defaults using its own sequences`)
}

// The parts of the fixture a copy doesn't carry, dropped from a source before comparing dumps.
export const DROP_NOT_COPIED = `
  DROP VIEW app.big_orders; DROP MATERIALIZED VIEW app.order_totals; DROP FUNCTION app.order_count(int); DROP PROCEDURE app.touch();
  DROP TRIGGER orders_touch ON app.orders; DROP FUNCTION app.orders_touch(); DROP RULE events_notify ON app.events;
  DROP POLICY customers_all ON app.customers; DROP SEQUENCE app.unused_seq; DROP TYPE app.pair; ALTER TABLE app.employees RESET (fillfactor);
  DROP TABLE app.measurements, app.vehicles, app.cars; DROP FOREIGN TABLE app.imported;`

// The fixture's tables a migration copies (migration-fixture.sql); tags needs a cluster,
// readings 18 or later.
export const FIXTURE_TABLES = ['customers', 'employees', 'orders', 'order_lines', 'shipments', 'returns', 'events', 'bookings', 'Odd "Names" Here']

// Each sequence of a schema: its last_value and is_called.
export const sequenceState = (side: Side, schema: string) => withDb(side.server, side.database, async (sql) => {
  const names = (await sql`SELECT relname FROM pg_class WHERE relkind = 'S' AND relnamespace = ${schema}::regnamespace ORDER BY relname`).map((r) => r.relname as string)
  const state: Record<string, string> = {}
  for (const name of names) {
    const [row] = await sql.unsafe(`SELECT last_value::text || ' ' || is_called AS v FROM "${schema}"."${name}"`)
    state[name] = row.v as string
  }
  return state
})

// The structure and rows of the user's schemas, to see that a failed run changed nothing.
export const databaseState = (side: Side) => withDb(side.server, side.database, async (sql) => {
  const relations = await sql.unsafe(`
    SELECT n.nspname AS schema, c.relname AS name, c.relkind AS kind,
      (SELECT string_agg(a.attname || ' ' || format_type(a.atttypid, a.atttypmod), ', ' ORDER BY a.attnum) FROM pg_attribute a
        WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns,
      (SELECT string_agg(conname || ' ' || pg_get_constraintdef(oid), ', ' ORDER BY conname) FROM pg_constraint WHERE conrelid = c.oid) AS constraints
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND c.relkind IN ('r', 'v', 'S', 'i')
    ORDER BY 1, 2`)
  const rows: Record<string, string> = {}
  for (const r of relations.filter((r) => r.kind === 'r')) {
    const [row] = await sql.unsafe(`SELECT count(*) || ' ' || coalesce(md5(string_agg(t::text, '|' ORDER BY t::text)), '') AS v FROM "${r.schema}"."${(r.name as string).replaceAll('"', '""')}" t`)
    rows[`${r.schema}.${r.name}`] = row.v as string
  }
  return { relations: [...relations], rows }
})
