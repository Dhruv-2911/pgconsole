// RunSqlFile through the RPC handler, against PGlite: run tokens, IAM and the sql.file audit.
import { mkdtemp, rm, writeFile } from 'fs/promises'
import { randomBytes } from 'crypto'
import os from 'os'
import path from 'path'
import postgres from 'postgres'
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { Code, ConnectError, type HandlerContext } from '@connectrpc/connect'
import type { PartialMessage } from '@bufbuild/protobuf'
import { GetAuditLogEntriesRequest, RunSqlFileRequest, type RunSqlFileResponse } from '../src/gen/query_pb'
// server/connect.ts registers the services as it loads, and query-service imports it: load it first.
import '../server/connect'
import { queryServiceHandlers } from '../server/services/query-service'
import {
  createExportFileRegistry, setExportFileRegistry, setImportFileRegistry, setSqlFileRegistry, IMPORT_TOKEN_TTL_MS, type ExportFileRegistry,
} from '../server/lib/export-file'
import { loadConfigFromString } from '../server/lib/config'
import { clearAuditEventsForTest, listAuditEvents } from '../server/lib/audit'
import { startDemoDatabase, stopDemoDatabase } from '../server/lib/demo'

let port: number
let tmp: string
let registry: ExportFileRegistry

function connectionToml(extra = '') {
  return `${extra}
[[connections]]
id = "pg"
name = "PGlite"
host = "127.0.0.1"
port = ${port}
database = "postgres"
username = "postgres"
ssl_mode = "disable"
lazy = true
`
}

// The PGlite socket serves one connection at a time, so every check opens and closes its own.
async function withDb<T>(fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres({ host: '127.0.0.1', port, database: 'postgres', username: 'postgres', ssl: false, max: 1, onnotice: () => {} })
  try {
    return await fn(sql)
  } finally {
    await sql.end()
  }
}

const rowsOf = (table: string) =>
  withDb(async (db) => (await db.unsafe(`SELECT t::text AS row FROM ${table} t ORDER BY t::text COLLATE "C"`)).map((r) => r.row as string))
const tableExists = (name: string) => withDb(async (db) => (await db`SELECT to_regclass(${name}) IS NOT NULL AS found`)[0].found as boolean)

async function file(name: string, content: string): Promise<string> {
  const filePath = path.join(tmp, name)
  await writeFile(filePath, content)
  return filePath
}

const GUEST = { email: 'guest', name: 'Guest' }
const ALICE = { email: 'alice@example.com', name: 'Alice' }

function context(signal: AbortSignal, user = GUEST): HandlerContext {
  return { values: new Map([['user', user]]), signal } as unknown as HandlerContext
}

// A token for a file, as the desktop app's Open dialog would send it.
function choose(filePath: string, files: ExportFileRegistry = registry): string {
  const token = randomBytes(32).toString('base64url')
  files.add(token, filePath)
  return token
}

async function rpcRun(
  req: PartialMessage<RunSqlFileRequest>,
  options: { signal?: AbortSignal; user?: typeof GUEST; onResponse?: (res: PartialMessage<RunSqlFileResponse>) => void } = {},
) {
  const responses: PartialMessage<RunSqlFileResponse>[] = []
  const stream = queryServiceHandlers.runSqlFile!(new RunSqlFileRequest({ connectionId: 'pg', mode: 'transaction', searchPath: 'public', ...req }),
    context(options.signal ?? new AbortController().signal, options.user))
  for await (const res of stream) {
    responses.push(res)
    options.onResponse?.(res)
  }
  return responses
}

async function rpcFailure(promise: Promise<unknown>): Promise<ConnectError> {
  try {
    await promise
  } catch (err) {
    return ConnectError.from(err)
  }
  throw new Error('expected the call to fail')
}

const FILE_GONE = 'The file chosen for this run is no longer available; choose the file again'
const ORDINARY = "CREATE TABLE rpc_a (id int PRIMARY KEY, note text);\nINSERT INTO rpc_a VALUES (1, 'one');\nINSERT INTO rpc_a VALUES (2, 'two');\n"
const FAILING = "CREATE TABLE rpc_a (id int PRIMARY KEY, note text);\nINSERT INTO rpc_a VALUES (1, 'one');\nINSERT INTO rpc_a VALUES (1, 'again');\nINSERT INTO rpc_a VALUES (2, 'two');\n"

beforeAll(async () => {
  port = await startDemoDatabase()
}, 120_000)

afterAll(async () => {
  await stopDemoDatabase()
})

beforeEach(async () => {
  await loadConfigFromString(connectionToml())
  registry = createExportFileRegistry(Date.now, IMPORT_TOKEN_TTL_MS)
  setSqlFileRegistry(registry)
  clearAuditEventsForTest()
  tmp = await mkdtemp(path.join(os.tmpdir(), 'pgconsole-run-rpc-'))
  await withDb((db) => db.unsafe('DROP TABLE IF EXISTS public.rpc_a, public.rpc_b'))
})

afterEach(async () => {
  setSqlFileRegistry(undefined)
  setImportFileRegistry(undefined)
  setExportFileRegistry(undefined)
  await rm(tmp, { recursive: true, force: true })
})

describe('RunSqlFile', () => {
  it('streams progress, then the counts, in one transaction; the token works once', async () => {
    const token = choose(await file('ok.sql', ORDINARY))
    const responses = await rpcRun({ fileToken: token })
    expect(responses.length).toBeGreaterThan(1)
    expect(responses[0]).toMatchObject({ statements: 1n, failed: 0n, line: 1 })
    expect(responses.at(-1)).toEqual({
      statements: 3n, failed: 0n, bytesRead: BigInt(Buffer.byteLength(ORDINARY)), line: 3, done: true, outcome: 'completed', errors: [], skipped: [],
    })
    expect(await rowsOf('rpc_a')).toEqual(['(1,one)', '(2,two)'])

    const again = await rpcFailure(rpcRun({ fileToken: token }))
    expect(again.code).toBe(Code.NotFound)
    expect(again.rawMessage).toBe(FILE_GONE)
  })

  it('ends with the errors and their lines, in each mode', async () => {
    const stopped = await rpcRun({ fileToken: choose(await file('stop.sql', FAILING)) })
    expect(stopped.at(-1)).toMatchObject({
      statements: 2n, failed: 1n, done: true, outcome: 'failed',
      errors: [{ line: 3, message: 'Line 3: duplicate key value violates unique constraint "rpc_a_pkey"' }],
    })
    expect(await tableExists('public.rpc_a')).toBe(false)

    const continued = await rpcRun({ fileToken: choose(await file('go-on.sql', FAILING)), mode: 'statements', continueOnError: true })
    expect(continued.at(-1)).toMatchObject({ statements: 3n, failed: 1n, done: true, outcome: 'completed', errors: [{ line: 3 }] })
    expect(await rowsOf('rpc_a')).toEqual(['(1,one)', '(2,two)'])
  })

  it("ends with the SETs it skipped, of settings the server doesn't have", async () => {
    const content = 'CREATE TABLE rpc_a (id int);\nSET no_such_setting = 0;\nINSERT INTO rpc_a VALUES (1);\n'
    const responses = await rpcRun({ fileToken: choose(await file('skip.sql', content)) })
    expect(responses.at(-1)).toMatchObject({
      statements: 2n, failed: 0n, done: true, outcome: 'completed', errors: [], skipped: [{ line: 2, setting: 'no_such_setting' }],
    })
    expect(await rowsOf('rpc_a')).toEqual(['(1)'])
  })

  it("refuses unknown and expired tokens, and an export's or an import's token", async () => {
    const filePath = await file('t.sql', ORDINARY)
    const unknown = await rpcFailure(rpcRun({ fileToken: 'unknown' }))
    expect(unknown.code).toBe(Code.NotFound)
    expect(unknown.rawMessage).toBe(FILE_GONE)

    let now = 0
    const clocked = createExportFileRegistry(() => now, IMPORT_TOKEN_TTL_MS)
    setSqlFileRegistry(clocked)
    const token = choose(filePath, clocked)
    now = IMPORT_TOKEN_TTL_MS + 1
    expect((await rpcFailure(rpcRun({ fileToken: token }))).code).toBe(Code.NotFound)

    const exports = createExportFileRegistry()
    setExportFileRegistry(exports)
    const imports = createExportFileRegistry(Date.now, IMPORT_TOKEN_TTL_MS)
    setImportFileRegistry(imports)
    expect((await rpcFailure(rpcRun({ fileToken: choose(filePath, exports) }))).code).toBe(Code.NotFound)
    expect((await rpcFailure(rpcRun({ fileToken: choose(filePath, imports) }))).code).toBe(Code.NotFound)
    expect(await tableExists('public.rpc_a')).toBe(false)
  })

  it('is refused outside the desktop app, and for an unknown mode', async () => {
    const token = choose(await file('d.sql', ORDINARY))
    expect((await rpcFailure(rpcRun({ fileToken: token, mode: 'all-at-once' }))).code).toBe(Code.InvalidArgument)
    setSqlFileRegistry(undefined)
    const err = await rpcFailure(rpcRun({ fileToken: token }))
    expect(err.code).toBe(Code.FailedPrecondition)
    expect(err.rawMessage).toBe('Running a SQL file is only available in the desktop app')
    expect(registry.peek(token)).toBeDefined()
  })
})

describe('RunSqlFile: permissions', () => {
  it('stops at the first statement needing a permission the user lacks, before it runs', async () => {
    await withDb((db) => db.unsafe('CREATE TABLE public.rpc_b (id int)'))
    await loadConfigFromString(connectionToml(`
[auth]
jwt_secret = "test-secret-key-at-least-32-characters-long"

[[users]]
email = "alice@example.com"
password = "pw"

[[iam]]
connection = "pg"
permissions = ["read", "write"]
members = ["user:alice@example.com"]
`))
    const content = 'INSERT INTO rpc_b VALUES (1);\nCREATE TABLE rpc_a (id int);\nINSERT INTO rpc_b VALUES (2);\n'
    for (const mode of ['transaction', 'statements']) {
      const err = await rpcFailure(rpcRun({ fileToken: choose(await file(`${mode}.sql`, content)), mode }, { user: ALICE }))
      expect(err.code).toBe(Code.PermissionDenied)
      expect(err.rawMessage).toBe("Permission denied: run a SQL file (line 2) requires 'ddl' permission")
      expect(await tableExists('public.rpc_a')).toBe(false)
    }
    // statement by statement, the INSERT before it stays
    expect(await rowsOf('rpc_b')).toEqual(['(1)'])
    expect(listAuditEvents('pg', 10).map((event) => 'outcome' in event && [event.outcome, event.error]))
      .toEqual([['failed', "Permission denied: run a SQL file (line 2) requires 'ddl' permission"], ['failed', "Permission denied: run a SQL file (line 2) requires 'ddl' permission"]])
  })
})

describe('RunSqlFile: audit', () => {
  it('records each completed, failed and cancelled run once', async () => {
    await rpcRun({ fileToken: choose(await file('done.sql', ORDINARY)) })
    await withDb((db) => db.unsafe('DROP TABLE rpc_a'))
    await rpcRun({ fileToken: choose(await file('failed.sql', FAILING)), mode: 'statements' })
    await withDb((db) => db.unsafe('DROP TABLE rpc_a'))
    const controller = new AbortController()
    const cancelled = await rpcFailure(rpcRun(
      { fileToken: choose(await file('cancelled.sql', ORDINARY)) },
      { signal: controller.signal, onResponse: () => controller.abort() },
    ))
    expect(cancelled.code).toBe(Code.Canceled)
    expect(await tableExists('public.rpc_a')).toBe(false)

    const events = listAuditEvents('pg', 10).reverse()
    expect(events).toHaveLength(3)
    expect(events[0]).toEqual({
      type: 'audit', ts: expect.any(String), action: 'sql.file', actor: 'guest', connection: 'pg', database: 'postgres',
      file: 'done.sql', mode: 'transaction', statements: 3, failed: 0, outcome: 'completed', success: true, error: undefined, source: 'web',
    })
    expect(events[1]).toMatchObject({
      file: 'failed.sql', mode: 'statements', statements: 2, failed: 1, outcome: 'failed', success: false,
      error: 'Line 3: duplicate key value violates unique constraint "rpc_a_pkey"',
    })
    expect(events[2]).toMatchObject({ file: 'cancelled.sql', mode: 'transaction', outcome: 'cancelled', success: false })

    const { entries } = await queryServiceHandlers.getAuditLogEntries!(new GetAuditLogEntriesRequest({ connectionId: 'pg' }), context(new AbortController().signal))
    expect(entries?.map((entry) => [entry.action, entry.sql, entry.success, entry.error])).toEqual([
      ['sql.file', 'run cancelled.sql (transaction)', false, ''],
      ['sql.file', 'run failed.sql (statements)', false, 'Line 3: duplicate key value violates unique constraint "rpc_a_pkey"'],
      ['sql.file', 'run done.sql (transaction)', true, ''],
    ])
  })
})
