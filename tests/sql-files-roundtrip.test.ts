// The round trip on scratch clusters of each installed PostgreSQL 16-19 (tests/pg-cluster.ts),
// run only with PGCONSOLE_PG_DUMP_TEST=1: objects.sql, loaded by a non-superuser and dumped by
// that version's pg_dump, runs into an empty database in both modes with the same schema and
// rows; the committed fixture dumps run the same way; pg_dump 19's dump of a 16 server runs back
// there; a running statement is cancelled.
import { execFile } from 'child_process'
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import { promisify } from 'util'
import postgres from 'postgres'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { runSqlFile, RunCancelledError, type RunMode } from '../server/lib/sql-file/run'
import { installedMajors, pgBinDir, startCluster, type ScratchCluster } from './pg-cluster'

const enabled = !!process.env.PGCONSOLE_PG_DUMP_TEST
const FIXTURES = path.join(__dirname, 'sql-files')
const execFileAsync = promisify(execFile)

// psql, pg_dump… of the cluster's version, without the environment's PG* settings.
function tool(cluster: ScratchCluster, name: string, args: string[]) {
  return execFileAsync(path.join(cluster.binDir, name), ['-h', cluster.host, '-p', String(cluster.port), ...args], {
    env: { PATH: process.env.PATH },
    maxBuffer: 64 * 1024 * 1024,
  })
}

const psql = (cluster: ScratchCluster, database: string, user: string, args: string[]) =>
  tool(cluster, 'psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-U', user, '-d', database, ...args])

async function withDb<T>(cluster: ScratchCluster, database: string, fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres({ host: cluster.host, port: cluster.port, database, username: 'postgres', max: 1, onnotice: () => {} })
  try {
    return await fn(sql)
  } finally {
    await sql.end()
  }
}

const details = (cluster: ScratchCluster, database: string) =>
  ({ host: cluster.host, port: cluster.port, database, username: 'app', password: undefined, sslMode: 'disable' })

function runFile(cluster: ScratchCluster, database: string, filePath: string, mode: RunMode, signal = new AbortController().signal, appUser = 'roundtrip') {
  return runSqlFile({
    details: details(cluster, database), appUser, filePath, mode, continueOnError: false, searchPath: 'public', signal,
    progress: { statements: 0, failed: 0, bytesRead: 0, line: 0 }, onProgress: () => {}, checkPermissions: () => {},
  })
}

// The schema as pg_dump writes it, without the \restrict keys, which change with every dump
async function schemaOf(cluster: ScratchCluster, database: string): Promise<string> {
  const { stdout } = await tool(cluster, 'pg_dump', ['-U', 'app', '-d', database, '--schema-only'])
  return stdout.split('\n').filter((line) => !line.startsWith('\\restrict') && !line.startsWith('\\unrestrict')).join('\n')
}

// Every table's and materialized view's rows as text, sorted, and the sequences' values
function contentsOf(cluster: ScratchCluster, database: string): Promise<Record<string, string[]>> {
  return withDb(cluster, database, async (sql) => {
    const relations = await sql`
      SELECT format('%I.%I', n.nspname, c.relname) AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'm') AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%'`
    const contents: Record<string, string[]> = {}
    for (const { name } of relations) contents[name] = (await sql.unsafe(`SELECT t::text AS row FROM ${name} t`)).map((row) => row.row as string).sort()
    contents.sequences = (await sql`SELECT format('%I.%I', schemaname, sequencename) || ' ' || coalesce(last_value::text, '') AS value FROM pg_sequences`)
      .map((row) => row.value as string).sort()
    return contents
  })
}

async function waitFor(check: () => Promise<boolean>, what: string): Promise<void> {
  for (let tries = 0; tries < 100; tries++) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`timed out waiting for ${what}`)
}

for (const major of [16, 17, 18, 19]) {
  describe.skipIf(!enabled || !pgBinDir(major))(`pg_dump ${major}: the round trip`, () => {
    let cluster: ScratchCluster
    let tmp: string
    let dumpFile: string
    let schema: string
    let contents: Record<string, string[]>

    beforeAll(async () => {
      cluster = await startCluster(major)
      tmp = await mkdtemp(path.join(os.tmpdir(), `pgconsole-roundtrip-${major}-`))
      await psql(cluster, 'postgres', 'postgres', ['-c', 'CREATE ROLE app LOGIN', '-c', 'CREATE DATABASE src OWNER app'])
      await psql(cluster, 'src', 'app', ['-f', path.join(FIXTURES, 'objects.sql')])
      dumpFile = path.join(tmp, 'src.sql')
      await tool(cluster, 'pg_dump', ['-U', 'app', '-d', 'src', '-f', dumpFile])
      schema = await schemaOf(cluster, 'src')
      contents = await contentsOf(cluster, 'src')
    }, 120_000)

    afterAll(async () => {
      await cluster?.stop()
      if (tmp) await rm(tmp, { recursive: true, force: true })
    })

    async function runInto(database: string, filePath: string, mode: RunMode) {
      await psql(cluster, 'postgres', 'postgres', ['-c', `CREATE DATABASE ${database} OWNER app`])
      const result = await runFile(cluster, database, filePath, mode)
      expect(result).toMatchObject({ outcome: 'completed', failed: 0, errors: [] })
      expect(await schemaOf(cluster, database)).toBe(schema)
      expect(await contentsOf(cluster, database)).toEqual(contents)
    }

    it('has every kind of row to compare', () => {
      expect(Object.keys(contents)).toHaveLength(10)
      expect(contents['app.orders']).toHaveLength(41)
    })

    it.each(['transaction', 'statements'] as const)('runs its dump into an empty database, %s mode', async (mode) => {
      await runInto(`dst_${mode}`, dumpFile, mode)
    }, 120_000)

    it(`runs the committed pg_dump-${major}.sql the same way`, async () => {
      await runInto('dst_fixture', path.join(FIXTURES, `pg_dump-${major}.sql`), 'transaction')
    }, 120_000)
  })
}

// pg_dump 17 and later write SET transaction_timeout = 0 even for an older server; the run skips
// it on a 16 server, which doesn't have that setting, and says so.
describe.skipIf(!enabled || !pgBinDir(16) || !pgBinDir(19))('pg_dump 19 of a 16 server, run back there', () => {
  let cluster: ScratchCluster
  let tmp: string
  let dumpFile: string
  let timeoutLine: number
  let schema: string
  let contents: Record<string, string[]>

  beforeAll(async () => {
    cluster = await startCluster(16)
    tmp = await mkdtemp(path.join(os.tmpdir(), 'pgconsole-roundtrip-16-19-'))
    await psql(cluster, 'postgres', 'postgres', ['-c', 'CREATE ROLE app LOGIN', '-c', 'CREATE DATABASE src OWNER app'])
    await psql(cluster, 'src', 'app', ['-f', path.join(FIXTURES, 'objects.sql')])
    dumpFile = path.join(tmp, 'src.sql')
    await execFileAsync(path.join(pgBinDir(19)!, 'pg_dump'), ['-h', cluster.host, '-p', String(cluster.port), '-U', 'app', '-d', 'src', '-f', dumpFile],
      { env: { PATH: process.env.PATH } })
    timeoutLine = (await readFile(dumpFile, 'utf8')).split('\n').indexOf('SET transaction_timeout = 0;') + 1
    schema = await schemaOf(cluster, 'src')
    contents = await contentsOf(cluster, 'src')
  }, 120_000)

  afterAll(async () => {
    await cluster?.stop()
    if (tmp) await rm(tmp, { recursive: true, force: true })
  })

  it('has a dump that sets transaction_timeout', () => {
    expect(timeoutLine).toBeGreaterThan(0)
  })

  it.each(['transaction', 'statements'] as const)('runs it into an empty database, skipping that SET, %s mode', async (mode) => {
    const database = `dst_${mode}`
    await psql(cluster, 'postgres', 'postgres', ['-c', `CREATE DATABASE ${database} OWNER app`])
    const result = await runFile(cluster, database, dumpFile, mode)
    expect(result).toMatchObject({ outcome: 'completed', failed: 0, errors: [], skipped: [{ line: timeoutLine, setting: 'transaction_timeout' }] })
    expect(await schemaOf(cluster, database)).toBe(schema)
    expect(await contentsOf(cluster, database)).toEqual(contents)
  }, 120_000)

  it("doesn't take a setting the role can't read for one the server doesn't have", async () => {
    await psql(cluster, 'postgres', 'postgres', ['-c', 'CREATE DATABASE dst_unreadable OWNER app', '-c', 'GRANT SET ON PARAMETER session_preload_libraries TO app'])
    await expect(psql(cluster, 'postgres', 'app', ['-c', 'SHOW session_preload_libraries'])).rejects.toThrow('permission denied to examine')
    const filePath = path.join(tmp, 'unreadable.sql')
    await writeFile(filePath, "SET session_preload_libraries = '';\nSET no_such_setting = 0;\nCREATE TABLE after_check (id int);\n")
    const result = await runFile(cluster, 'dst_unreadable', filePath, 'transaction')
    expect(result).toMatchObject({ statements: 2, failed: 0, outcome: 'completed', skipped: [{ line: 2, setting: 'no_such_setting' }] })
  }, 60_000)
})

const majors = installedMajors()

describe.skipIf(!enabled || majors.length === 0)('cancelling a running statement (scratch cluster)', () => {
  let cluster: ScratchCluster
  let tmp: string

  beforeAll(async () => {
    cluster = await startCluster(majors[majors.length - 1])
    tmp = await mkdtemp(path.join(os.tmpdir(), 'pgconsole-run-cancel-'))
    await psql(cluster, 'postgres', 'postgres', ['-c', 'CREATE ROLE app LOGIN'])
  }, 60_000)

  afterAll(async () => {
    await cluster?.stop()
    if (tmp) await rm(tmp, { recursive: true, force: true })
  })

  it.each(['transaction', 'statements'] as const)('stops pg_sleep(30) within a second, %s mode', async (mode) => {
    const database = `cancel_${mode}`
    const appUser = `cancel-${mode}`
    await psql(cluster, 'postgres', 'postgres', ['-c', `CREATE DATABASE ${database} OWNER app`])
    const filePath = path.join(tmp, `${mode}.sql`)
    await writeFile(filePath, 'CREATE TABLE cancel_a (id int);\nSELECT pg_sleep(30);\nCREATE TABLE cancel_b (id int);\n')
    const sessions = (state: string) => withDb(cluster, database, async (sql) =>
      (await sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = ${`pgconsole/${appUser}`} AND state LIKE ${state}`)[0].n as number)

    const controller = new AbortController()
    const run = runFile(cluster, database, filePath, mode, controller.signal, appUser)
    run.catch(() => {})
    await waitFor(async () => (await sessions('active')) === 1, 'pg_sleep to run')
    const cancelled = Date.now()
    controller.abort()
    await expect(run).rejects.toBeInstanceOf(RunCancelledError)
    expect(Date.now() - cancelled).toBeLessThan(1000)

    const tables = await withDb(cluster, database, async (sql) =>
      (await sql`SELECT relname FROM pg_class WHERE relname LIKE 'cancel_%' AND relkind = 'r' ORDER BY 1`).map((row) => row.relname))
    expect(tables).toEqual(mode === 'statements' ? ['cancel_a'] : [])
    await waitFor(async () => (await sessions('%')) === 0, 'the session to end')
  }, 60_000)
})
