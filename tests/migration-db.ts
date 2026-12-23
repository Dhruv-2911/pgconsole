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
