import { existsSync } from 'fs'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'fs/promises'
import { randomBytes } from 'crypto'
import os from 'os'
import path from 'path'
import postgres from 'postgres'
import Papa from 'papaparse'
import { strFromU8, unzipSync } from 'fflate'
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { Code, ConnectError, type HandlerContext } from '@connectrpc/connect'
import type { PartialMessage } from '@bufbuild/protobuf'
import { ExportToFileRequest, type ExportToFileResponse } from '../src/gen/query_pb'
// server/connect.ts registers the services as it loads, and query-service imports it: load it first.
import '../server/connect'
import { queryServiceHandlers } from '../server/services/query-service'
import { createExportFileRegistry, exportToFile, setExportFileRegistry, type ExportFileRegistry } from '../server/lib/export-file'
import { loadConfigFromString } from '../server/lib/config'
import { clearAuditEventsForTest, listAuditEvents } from '../server/lib/audit'
import { startDemoDatabase, stopDemoDatabase } from '../server/lib/demo'
import { ExcelRowLimitError } from '../src/lib/export/xlsx'

const GUEST = { email: 'guest', name: 'Guest' }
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

beforeAll(async () => {
  port = await startDemoDatabase()
  await withDb(async (sql) => {
    await sql.unsafe(`
      CREATE TABLE public.exp_mixed (id int4 PRIMARY KEY, n numeric, f float8, b bool, j jsonb, t text, d date, x bytea, arr int4[]);
      INSERT INTO public.exp_mixed
      SELECT g,
        CASE WHEN g % 7 = 0 THEN NULL ELSE '123456789012345678901234567890.5'::numeric + g END,
        g / 3.0::float8,
        CASE WHEN g % 11 = 0 THEN NULL ELSE g % 2 = 0 END,
        jsonb_build_object('g', g, 's', 'a"b'),
        CASE g % 5 WHEN 0 THEN NULL WHEN 1 THEN '=1+1' WHEN 2 THEN 'comma, "quote"' WHEN 3 THEN E'line\\nbreak' ELSE 'plain ' || g END,
        date '2026-01-01' + g,
        decode('00ff', 'hex'),
        ARRAY[g, g + 1]
      FROM generate_series(1, 10000) g;

      CREATE TABLE public.exp_sample AS SELECT * FROM public.exp_mixed WHERE id <= 200;

      CREATE TABLE public.exp_customers (id int4 PRIMARY KEY, name text, country text);
      INSERT INTO public.exp_customers VALUES (1, 'Asha', 'IN'), (2, 'Ben', 'GB'), (3, 'Chen', 'IN');
      CREATE TABLE public.exp_orders (id int4 PRIMARY KEY, customer_id int4, note text);
      INSERT INTO public.exp_orders VALUES (10, 1, 'first'), (11, 2, 'second'), (12, 3, NULL), (13, 1, 'fourth');

      CREATE SCHEMA other;
      CREATE TABLE other.things (id int4, label text);
      INSERT INTO other.things VALUES (1, 'only in other'), (2, 'also in other');

      CREATE SEQUENCE public.exp_seq;
      CREATE VIEW public.exp_view AS SELECT id, name FROM public.exp_customers;

      CREATE TABLE public.exp_big (id int4, payload text);
      INSERT INTO public.exp_big SELECT g, repeat('x', 40) || g FROM generate_series(1, 300000) g;
    `)
  })
}, 120_000)

afterAll(async () => {
  await stopDemoDatabase()
})

beforeEach(async () => {
  await loadConfigFromString(connectionToml())
  tmp = await mkdtemp(path.join(os.tmpdir(), 'pgconsole-export-'))
  registry = createExportFileRegistry()
  setExportFileRegistry(registry)
  clearAuditEventsForTest()
})

afterEach(async () => {
  setExportFileRegistry(undefined)
  await rm(tmp, { recursive: true, force: true })
})

function context(signal: AbortSignal, user: { email: string; name: string } = GUEST): HandlerContext {
  return { values: new Map([['user', user]]), signal } as unknown as HandlerContext
}

// A token for a file in the test folder, as the desktop app's Save dialog would send it.
function chooseFile(name: string): { token: string; filePath: string } {
  const token = randomBytes(32).toString('base64url')
  const filePath = path.join(tmp, name)
  registry.add(token, filePath)
  return { token, filePath }
}

async function runExport(
  req: PartialMessage<ExportToFileRequest>,
  options: { signal?: AbortSignal; user?: { email: string; name: string }; onResponse?: (res: PartialMessage<ExportToFileResponse>) => void } = {},
) {
  const responses: PartialMessage<ExportToFileResponse>[] = []
  const stream = queryServiceHandlers.exportToFile!(new ExportToFileRequest(req), context(options.signal ?? new AbortController().signal, options.user))
  for await (const res of stream) {
    responses.push(res)
    options.onResponse?.(res)
  }
  return responses
}

async function failure(promise: Promise<unknown>): Promise<ConnectError> {
  try {
    await promise
  } catch (err) {
    return ConnectError.from(err)
  }
  throw new Error('expected the export to fail')
}

const tableSource = (schema: string, table: string) => ({ case: 'table' as const, value: { schema, table } })
const querySource = (sql: string, searchPath = '') => ({ case: 'query' as const, value: { sql, searchPath } })

describe('ExportToFile: a whole table', () => {
  it('writes every value as the text Postgres gives, and leaves only the finished file', async () => {
    const { token, filePath } = chooseFile('exp_mixed.csv')

    const responses = await runExport({ connectionId: 'pg', source: tableSource('public', 'exp_mixed'), format: 'csv', fileToken: token })

    const last = responses.at(-1)!
    expect(last).toMatchObject({ done: true, rows: 10000n, fileName: 'exp_mixed.csv', cellsCut: 0 })
    expect(await readdir(tmp)).toEqual(['exp_mixed.csv'])
    const expected = await withDb((sql) => sql.unsafe('SELECT * FROM public.exp_mixed').raw())
    const parsed = Papa.parse<string[]>(await readFile(filePath, 'utf8'), { newline: '\r\n' }).data
    expect(parsed[0]).toEqual(['id', 'n', 'f', 'b', 'j', 't', 'd', 'x', 'arr'])
    expect(parsed).toHaveLength(10001)
    const expectedRows = expected.map((row) =>
      row.map((value, i) => {
        const text = value === null ? '' : value.toString('utf8')
        return i === 5 && text.startsWith('=') ? `'${text}` : text  // the formula guard on text
      }),
    )
    expect(parsed.slice(1)).toEqual(expectedRows)
    expect(parsed[1][1]).toBe('123456789012345678901234567891.5')
    expect(parsed[1][7]).toBe('\\x00ff')
  })

  it("writes NULL and empty text as Postgres's own COPY … CSV does", async () => {
    await withDb((db) => db.unsafe(`
      CREATE TABLE public.exp_empty (id int4, t text);
      INSERT INTO public.exp_empty VALUES (1, NULL), (2, ''), (3, 'a,b'), (4, 'say "hi"'), (5, ' padded ')`))
    const { token, filePath } = chooseFile('exp_empty.csv')

    await runExport({ connectionId: 'pg', source: tableSource('public', 'exp_empty'), format: 'csv', fileToken: token })

    const copy = await withDb(async (db) => {
      const chunks: Buffer[] = []
      for await (const chunk of await db.unsafe('COPY (SELECT * FROM public.exp_empty ORDER BY id) TO STDOUT WITH (FORMAT csv, HEADER)').readable()) chunks.push(chunk)
      await db.unsafe('DROP TABLE public.exp_empty')
      return Buffer.concat(chunks).toString('utf8')
    })
    const ours = await readFile(filePath, 'utf8')
    expect(ours).toBe('id,t\r\n1,\r\n2,""\r\n3,"a,b"\r\n4,"say ""hi"""\r\n5," padded "')
    // The same fields: COPY ends lines with \n, and doesn't quote padded text.
    expect(ours.replaceAll('\r\n', '\n').replace('" padded "', ' padded ') + '\n').toBe(copy)
  })

  it('writes TSV, JSON, Markdown and Excel', async () => {
    const files = Object.fromEntries(['tsv', 'json', 'markdown', 'xlsx'].map((format) => [format, chooseFile(`exp_mixed.${format}`)]))

    for (const [format, { token }] of Object.entries(files)) {
      const responses = await runExport({ connectionId: 'pg', source: tableSource('public', 'exp_mixed'), format, fileToken: token })
      expect(responses.at(-1)).toMatchObject({ done: true, rows: 10000n })
    }

    const tsv = (await readFile(files.tsv.filePath, 'utf8')).split('\r\n')
    expect(tsv[0]).toBe('id\tn\tf\tb\tj\tt\td\tx\tarr')
    expect(tsv).toHaveLength(10001)

    const json = JSON.parse(await readFile(files.json.filePath, 'utf8'))
    expect(json).toHaveLength(10000)
    expect(json[0]).toEqual({ id: 1, n: Number('123456789012345678901234567891.5'), f: 1 / 3, b: false, j: { g: 1, s: 'a"b' }, t: '=1+1', d: '2026-01-02', x: '\\x00ff', arr: '{1,2}' })
    expect(json[6]).toMatchObject({ n: null })
    expect((await readFile(files.json.filePath, 'utf8')).includes('"n": 123456789012345678901234567891.5')).toBe(true)

    const markdown = (await readFile(files.markdown.filePath, 'utf8')).split('\n')
    expect(markdown[0]).toBe('| id | n | f | b | j | t | d | x | arr |')
    expect(markdown).toHaveLength(10003)

    const zip = unzipSync(new Uint8Array(await readFile(files.xlsx.filePath)))
    expect(strFromU8(zip['xl/workbook.xml'])).toContain('name="exp_mixed"')
    expect(strFromU8(zip['xl/worksheets/sheet1.xml']).match(/<row /g)).toHaveLength(10001)
    expect(await readdir(tmp)).toHaveLength(4)
  })

  // 200 rows of the same types: PGlite runs a script of 10,000 INSERTs too slowly for a test.
  it('writes SQL INSERT statements that recreate the rows', async () => {
    const { token, filePath } = chooseFile('exp_sample.sql')

    const responses = await runExport({ connectionId: 'pg', source: tableSource('public', 'exp_sample'), format: 'sql', fileToken: token })

    expect(responses.at(-1)).toMatchObject({ done: true, rows: 200n })
    const inserts = await readFile(filePath, 'utf8')
    expect(inserts.split('\n')[0]).toMatch(/^INSERT INTO "public"\."exp_sample" \("id", "n", "f", "b", "j", "t", "d", "x", "arr"\) VALUES \(1, /)
    const same = await withDb(async (sql) => {
      await sql.unsafe('CREATE SCHEMA copy; CREATE TABLE copy.exp_sample (LIKE public.exp_sample)')
      await sql.unsafe(inserts.replaceAll('INSERT INTO "public"."exp_sample" ', 'INSERT INTO "copy"."exp_sample" '))
      const [row] = await sql.unsafe(`
        SELECT (SELECT string_agg(t::text, '|' ORDER BY id) FROM public.exp_sample t) =
               (SELECT string_agg(t::text, '|' ORDER BY id) FROM copy.exp_sample t) AS same`)
      await sql.unsafe('DROP SCHEMA copy CASCADE')
      return row.same
    })
    expect(same).toBe(true)
  })

  it('refuses a view, and leaves no file', async () => {
    const { token } = chooseFile('view.csv')

    const err = await failure(runExport({ connectionId: 'pg', source: tableSource('public', 'exp_view'), format: 'csv', fileToken: token }))

    expect(err.rawMessage).toBe('There is no table public.exp_view')
    expect(await readdir(tmp)).toEqual([])
  })
})

describe('ExportToFile: a query', () => {
  it('writes exactly the rows of a query with a WHERE and a join, with NULLs and repeated names', async () => {
    const { token, filePath } = chooseFile('query.json')
    const sql = `SELECT c.name, o.id, c.id, o.note FROM exp_customers c JOIN exp_orders o ON o.customer_id = c.id WHERE c.country = 'IN' ORDER BY o.id`

    const responses = await runExport({ connectionId: 'pg', source: querySource(sql), format: 'json', fileToken: token })

    expect(responses.at(-1)).toMatchObject({ done: true, rows: 3n, fileName: 'query.json' })
    expect(JSON.parse(await readFile(filePath, 'utf8'))).toEqual([
      { name: 'Asha', id: 10, id_2: 1, note: 'first' },
      { name: 'Chen', id: 12, id_2: 3, note: null },
      { name: 'Asha', id: 13, id_2: 1, note: 'fourth' },
    ])
  })

  it("runs with the tab's search_path", async () => {
    const { token, filePath } = chooseFile('things.csv')

    await runExport({ connectionId: 'pg', source: querySource('SELECT label FROM things ORDER BY id', 'other, public'), format: 'csv', fileToken: token })

    expect(await readFile(filePath, 'utf8')).toBe('label\r\nonly in other\r\nalso in other')
  })

  it('writes the header of a query with no rows', async () => {
    const { token, filePath } = chooseFile('empty.csv')

    const responses = await runExport({ connectionId: 'pg', source: querySource('SELECT id, name FROM exp_customers WHERE false'), format: 'csv', fileToken: token })

    expect(responses.at(-1)).toMatchObject({ done: true, rows: 0n })
    expect(await readFile(filePath, 'utf8')).toBe('id,name\r\n')
  })

  it.each([
    ['an INSERT', "INSERT INTO exp_customers VALUES (9, 'Zed', 'IN')", 'csv', 'Only a single SELECT can be exported to a file'],
    ['an UPDATE', "UPDATE exp_customers SET name = 'Zed'", 'csv', 'Only a single SELECT can be exported to a file'],
    ['two statements', 'SELECT 1; SELECT 2', 'csv', 'Only a single SELECT can be exported to a file'],
    ['a DELETE inside a WITH', 'WITH gone AS (DELETE FROM exp_orders RETURNING *) SELECT * FROM gone', 'csv', 'Only a single SELECT can be exported to a file'],
    ['SQL that does not parse', 'SELEC 1', 'csv', 'Only a single SELECT can be exported to a file'],
    ['the SQL INSERT format', 'SELECT * FROM exp_customers', 'sql', "A query can't be exported as SQL INSERT statements; choose another format"],
  ])('refuses %s before anything runs, and keeps the token', async (_name, sql, format, message) => {
    const { token, filePath } = chooseFile('refused.out')

    const err = await failure(runExport({ connectionId: 'pg', source: querySource(sql), format, fileToken: token }))

    expect(err.code).toBe(Code.InvalidArgument)
    expect(err.rawMessage).toBe(message)
    expect(await readdir(tmp)).toEqual([])
    expect(registry.take(token)).toBe(filePath)
    expect(await withDb((db) => db`
      SELECT (SELECT count(*)::int FROM exp_customers) AS customers, (SELECT count(*)::int FROM exp_orders) AS orders,
             (SELECT bool_and(name <> 'Zed') FROM exp_customers) AS kept`)).toEqual([{ customers: 3, orders: 4, kept: true }])
  })

  it.each([
    ['nextval()', "SELECT nextval('exp_seq')", 'cannot execute nextval() in a read-only transaction'],
    ['SELECT … INTO', 'SELECT * INTO exp_orders_copy FROM exp_orders', 'cannot execute SELECT INTO in a read-only transaction'],
  ])('stops %s with the read-only transaction: nothing changes, and there is no file', async (_name, sql, message) => {
    const { token } = chooseFile('written.csv')

    const err = await failure(runExport({ connectionId: 'pg', source: querySource(sql), format: 'csv', fileToken: token }))

    expect(err.rawMessage).toBe(message)
    expect(await readdir(tmp)).toEqual([])
    const state = await withDb((db) => db`
      SELECT (SELECT count(*)::int FROM exp_orders) AS orders,
             (SELECT is_called FROM exp_seq) AS seq_called,
             to_regclass('public.exp_orders_copy') IS NULL AS no_copy`)
    expect(state).toEqual([{ orders: 4, seq_called: false, no_copy: true }])
  })
})

describe('ExportToFile: cancel', () => {
  it('leaves no part file, and a file already at the path is untouched', async () => {
    const { token, filePath } = chooseFile('big.csv')
    await writeFile(filePath, 'the old export')
    const controller = new AbortController()
    let sawPart = false

    const err = await failure(runExport(
      { connectionId: 'pg', source: tableSource('public', 'exp_big'), format: 'csv', fileToken: token },
      {
        signal: controller.signal,
        onResponse: () => {
          sawPart = existsSync(`${filePath}.part`)
          controller.abort()
        },
      },
    ))

    expect(err.code).toBe(Code.Canceled)
    expect(sawPart).toBe(true)
    expect(await readdir(tmp)).toEqual(['big.csv'])
    expect(await readFile(filePath, 'utf8')).toBe('the old export')
    // The read-only transaction was rolled back, not left open (PGlite shares one session).
    await withDb((db) => db.unsafe('CREATE TABLE after_cancel (x int); DROP TABLE after_cancel'))
  }, 60_000)
})

describe('ExportToFile: the chosen file', () => {
  it('refuses an unknown token, and writes nothing', async () => {
    const err = await failure(runExport({ connectionId: 'pg', source: tableSource('public', 'exp_customers'), format: 'csv', fileToken: 'made-up' }))

    expect(err.code).toBe(Code.NotFound)
    expect(err.rawMessage).toBe('The file chosen for this export is no longer available; export again and choose the file')
    expect(await readdir(tmp)).toEqual([])
  })

  it('refuses a token that was used', async () => {
    const { token } = chooseFile('once.csv')
    await runExport({ connectionId: 'pg', source: tableSource('public', 'exp_customers'), format: 'csv', fileToken: token })

    const err = await failure(runExport({ connectionId: 'pg', source: tableSource('public', 'exp_orders'), format: 'csv', fileToken: token }))

    expect(err.code).toBe(Code.NotFound)
    expect(await readFile(path.join(tmp, 'once.csv'), 'utf8')).toMatch(/^id,name,country\r\n1,Asha,IN/)
  })

  it('refuses a token after 10 minutes', async () => {
    let now = 1_000_000
    registry = createExportFileRegistry(() => now)
    setExportFileRegistry(registry)
    const { token } = chooseFile('late.csv')
    now += 10 * 60_000 + 1

    const err = await failure(runExport({ connectionId: 'pg', source: tableSource('public', 'exp_customers'), format: 'csv', fileToken: token }))

    expect(err.code).toBe(Code.NotFound)
    expect(await readdir(tmp)).toEqual([])
  })

  it('is refused outside the desktop app', async () => {
    const { token } = chooseFile('web.csv')
    setExportFileRegistry(undefined)

    const err = await failure(runExport({ connectionId: 'pg', source: tableSource('public', 'exp_customers'), format: 'csv', fileToken: token }))

    expect(err.code).toBe(Code.FailedPrecondition)
    expect(err.rawMessage).toBe('Exporting to a file is only available in the desktop app')
  })

  it('refuses an unknown format', async () => {
    const { token } = chooseFile('x.pdf')

    const err = await failure(runExport({ connectionId: 'pg', source: tableSource('public', 'exp_customers'), format: 'pdf', fileToken: token }))

    expect(err.code).toBe(Code.InvalidArgument)
  })
})

describe('ExportToFile: permissions', () => {
  it("refuses a user without the export permission, and keeps the token", async () => {
    await loadConfigFromString(connectionToml(`
[auth]
jwt_secret = "test-secret-key-at-least-32-characters-long"

[[users]]
email = "alice@example.com"
password = "pw"

[[iam]]
connection = "pg"
permissions = ["read"]
members = ["user:alice@example.com"]
`))
    const { token, filePath } = chooseFile('denied.csv')

    const err = await failure(runExport(
      { connectionId: 'pg', source: tableSource('public', 'exp_customers'), format: 'csv', fileToken: token },
      { user: { email: 'alice@example.com', name: 'Alice' } },
    ))

    expect(err.code).toBe(Code.PermissionDenied)
    expect(err.rawMessage).toContain("'export'")
    expect(registry.take(token)).toBe(filePath)
  })
})

describe('ExportToFile: audit', () => {
  it('records each completed, failed and cancelled export with its rows and format', async () => {
    const done = chooseFile('done.csv')
    await runExport({ connectionId: 'pg', source: tableSource('public', 'exp_customers'), format: 'csv', fileToken: done.token })
    const failed = chooseFile('failed.json')
    await failure(runExport({ connectionId: 'pg', source: querySource("SELECT nextval('exp_seq')"), format: 'json', fileToken: failed.token }))
    const cancelled = chooseFile('cancelled.xlsx')
    const controller = new AbortController()
    await failure(runExport(
      { connectionId: 'pg', source: tableSource('public', 'exp_big'), format: 'xlsx', fileToken: cancelled.token },
      { signal: controller.signal, onResponse: () => controller.abort() },
    ))

    const events = listAuditEvents('pg', 10).reverse()
    expect(events.map((e) => e.action)).toEqual(['data.export', 'data.export', 'data.export'])
    expect(events[0]).toMatchObject({ actor: 'guest', database: 'postgres', sql: 'SELECT * FROM "public"."exp_customers"', row_count: 3, format: 'csv' })
    expect(events[1]).toMatchObject({ sql: "SELECT nextval('exp_seq')", row_count: 0, format: 'json' })
    expect(events[2]).toMatchObject({ sql: 'SELECT * FROM "public"."exp_big"', format: 'xlsx' })
    expect((events[2] as { row_count: number }).row_count).toBeGreaterThan(0)
    expect((events[2] as { row_count: number }).row_count).toBeLessThan(300000)
  }, 60_000)
})

describe('exportToFile: behind the parser', () => {
  it('stops a DELETE inside a WITH with the read-only transaction too', async () => {
    const filePath = path.join(tmp, 'gone.csv')

    const err = await exportToFile({
      details: { host: '127.0.0.1', port, database: 'postgres', username: 'postgres', password: undefined, sslMode: 'disable' },
      appUser: 'guest',
      source: { kind: 'query', sql: 'WITH gone AS (DELETE FROM exp_orders RETURNING *) SELECT * FROM gone', searchPath: '' },
      format: 'csv',
      filePath,
      signal: new AbortController().signal,
      progress: { rows: 0 },
      onProgress: () => {},
    }).catch((e: unknown) => e)

    expect((err as Error).message).toBe('cannot execute SELECT in a read-only transaction')
    expect(await readdir(tmp)).toEqual([])
    expect(await withDb((db) => db`SELECT count(*)::int AS orders FROM exp_orders`)).toEqual([{ orders: 4 }])
  })
})

describe('exportToFile: the Excel row limit', () => {
  it('stops with the message, and leaves no file', async () => {
    const filePath = path.join(tmp, 'limit.xlsx')

    const err = await exportToFile({
      details: { host: '127.0.0.1', port, database: 'postgres', username: 'postgres', password: undefined, sslMode: 'disable' },
      appUser: 'guest',
      source: { kind: 'table', schema: 'public', table: 'exp_orders' },
      format: 'xlsx',
      filePath,
      signal: new AbortController().signal,
      progress: { rows: 0 },
      onProgress: () => {},
      excelRowLimit: 3,
    }).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(ExcelRowLimitError)
    expect((err as Error).message).toBe('Excel holds at most 3 rows; export as CSV')
    expect(await readdir(tmp)).toEqual([])
  })
})

describe('the file registry', () => {
  it('gives each path once', () => {
    const files = createExportFileRegistry()
    files.add('a', '/tmp/a.csv')

    expect(files.take('a')).toBe('/tmp/a.csv')
    expect(files.take('a')).toBeUndefined()
  })

  it('keeps a token for 10 minutes', () => {
    let now = 0
    const files = createExportFileRegistry(() => now)
    files.add('a', '/tmp/a.csv')
    files.add('b', '/tmp/b.csv')

    now = 10 * 60_000
    expect(files.take('a')).toBe('/tmp/a.csv')
    now += 1
    expect(files.take('b')).toBeUndefined()
  })
})
