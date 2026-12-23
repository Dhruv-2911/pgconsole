// The SQL file runner against PGlite. Cancelling a statement that is running, the round trip of
// real dumps and scale are tested on scratch clusters (sql-files-roundtrip.test.ts, .scale.test.ts).
import { mkdtemp, rm, writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import postgres from 'postgres'
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import { runSqlFile, RunCancelledError, type RunMode, type RunProgress } from '../server/lib/sql-file/run'
import { startDemoDatabase, stopDemoDatabase } from '../server/lib/demo'
import type { Permission } from '../server/lib/config'

// PGlite crashes on a statement of more than about 1,000 rows, so batches stay small here.
const LIMITS = { rows: 50, bytes: 64_000 }

let port: number
let tmp: string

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

async function file(content: string | Uint8Array, name = 'run.sql'): Promise<string> {
  const filePath = path.join(tmp, name)
  await writeFile(filePath, content)
  return filePath
}

interface Run {
  mode?: RunMode
  continueOnError?: boolean
  searchPath?: string
  signal?: AbortSignal
  progress?: RunProgress
  onProgress?: () => void
  checkPermissions?: (permissions: Set<Permission>, line: number) => void
  maxStatementLength?: number
  maxErrors?: number
}

async function run(content: string | Uint8Array, options: Run = {}) {
  const progress = options.progress ?? { statements: 0, failed: 0, bytesRead: 0, line: 0 }
  const result = await runSqlFile({
    details: { host: '127.0.0.1', port, database: 'postgres', username: 'postgres', password: undefined, sslMode: 'disable' },
    appUser: 'guest',
    filePath: await file(content),
    mode: options.mode ?? 'transaction',
    continueOnError: options.continueOnError ?? false,
    searchPath: options.searchPath ?? 'public',
    signal: options.signal ?? new AbortController().signal,
    progress,
    onProgress: options.onProgress ?? (() => {}),
    checkPermissions: options.checkPermissions ?? (() => {}),
    batchLimits: LIMITS,
    maxStatementLength: options.maxStatementLength,
    maxErrors: options.maxErrors,
  })
  return { ...result, progress }
}

const failure = (promise: Promise<unknown>) => promise.then(() => { throw new Error('expected the run to fail') }, (err: unknown) => err as Error)

beforeAll(async () => {
  port = await startDemoDatabase()
}, 120_000)

afterAll(async () => {
  await stopDemoDatabase()
})

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'pgconsole-run-'))
  await withDb((db) => db.unsafe(`
    DROP SCHEMA IF EXISTS run_s, other_s CASCADE;
    DROP TABLE IF EXISTS public.run_a, public.run_b, public.run_copy, public.run_ident, public.run_after;
    CREATE TABLE public.run_copy (id int PRIMARY KEY, amount numeric(10, 2), note text);
    CREATE TABLE public.run_ident (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, label text, shout text GENERATED ALWAYS AS (upper(label)) STORED);
  `))
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rm(tmp, { recursive: true, force: true })
})

// Statement 3 starts on line 3; its error is on line 5.
const THIRD_FAILS = `CREATE TABLE run_a (id int PRIMARY KEY, note text);
INSERT INTO run_a VALUES (1, 'one');
INSERT INTO run_a
  VALUES (2, 'two'),
         (3, nope);
INSERT INTO run_a VALUES (4, 'four');
`

describe('runSqlFile: one transaction', () => {
  it('runs every statement of a file, and reports progress', async () => {
    const onProgress = vi.fn()
    const content = "CREATE TABLE run_a (id int, note text);\nINSERT INTO run_a VALUES (1, 'a;b'), (2, $$c'd$$);\n-- the end\n"
    const result = await run(content, { onProgress })
    expect(result).toEqual({
      statements: 2, failed: 0, errors: [], skipped: [], outcome: 'completed',
      progress: { statements: 2, failed: 0, bytesRead: Buffer.byteLength(content), line: 2 },
    })
    expect(onProgress).toHaveBeenCalled()
    expect(await rowsOf('run_a')).toEqual(['(1,a;b)', "(2,c'd)"])
  })

  it("changes nothing when a statement fails, and names the error's line", async () => {
    const result = await run(THIRD_FAILS)
    expect(result).toMatchObject({ statements: 2, failed: 1, outcome: 'failed', errors: [{ line: 5, message: 'Line 5: column "nope" does not exist' }] })
    expect(await tableExists('public.run_a')).toBe(false)
  })

  it.each([
    ['VACUUM run_copy', 'VACUUM'],
    ['CREATE INDEX CONCURRENTLY run_i ON run_copy (note)', 'CREATE INDEX CONCURRENTLY'],
    ['BEGIN', 'BEGIN'],
    ['COMMIT', 'COMMIT'],
  ])('refuses %s when reached, with nothing changed', async (statement, name) => {
    const result = await run(`CREATE TABLE run_a (id int);\n\n${statement};\nCREATE TABLE run_b (id int);`)
    expect(result).toMatchObject({
      statements: 1, failed: 1, outcome: 'failed',
      errors: [{ line: 3, message: `Line 3: ${name} can't run inside a transaction. Choose 'Each statement on its own'.` }],
    })
    expect(await tableExists('public.run_a')).toBe(false)
  })

  it('commits a file with a BOM and CRLF line ends', async () => {
    await run(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('CREATE TABLE run_a (id int);\r\nINSERT INTO run_a VALUES (1);\r\n')]))
    expect(await rowsOf('run_a')).toEqual(['(1)'])
  })
})

describe('runSqlFile: each statement on its own', () => {
  it('stops at the first error and keeps what ran', async () => {
    const result = await run(THIRD_FAILS, { mode: 'statements' })
    expect(result).toMatchObject({ statements: 2, failed: 1, outcome: 'failed', errors: [{ line: 5 }] })
    expect(await rowsOf('run_a')).toEqual(['(1,one)'])
  })

  it('continues past errors, with every error\'s line, keeping the first errors up to the limit', async () => {
    const content = `${THIRD_FAILS}INSERT INTO run_a VALUES (1, 'again');\nSELECT 1/0;\nINSERT INTO run_a VALUES (5, 'five');\n`
    const result = await run(content, { mode: 'statements', continueOnError: true })
    expect(result).toMatchObject({ statements: 4, failed: 3, outcome: 'completed' })
    expect(result.errors).toEqual([
      { line: 5, message: 'Line 5: column "nope" does not exist' },
      { line: 7, message: 'Line 7: duplicate key value violates unique constraint "run_a_pkey"' },
      { line: 8, message: 'Line 8: division by zero' },
    ])
    expect(await rowsOf('run_a')).toEqual(['(1,one)', '(4,four)', '(5,five)'])

    const limited = await run(content.replaceAll('run_a', 'run_b'), { mode: 'statements', continueOnError: true, maxErrors: 2 })
    expect(limited.failed).toBe(3)
    expect(limited.errors.map((error) => error.line)).toEqual([5, 7])
  })

  it("runs the file's own BEGIN … COMMIT and BEGIN … ROLLBACK", async () => {
    const result = await run(`CREATE TABLE run_a (id int);
BEGIN;
INSERT INTO run_a VALUES (1);
COMMIT;
BEGIN;
INSERT INTO run_a VALUES (2);
ROLLBACK;
`, { mode: 'statements' })
    expect(result).toMatchObject({ statements: 7, failed: 0, outcome: 'completed' })
    expect(await rowsOf('run_a')).toEqual(['(1)'])
  })

  it('rolls back a transaction the file leaves open, as psql does when it ends', async () => {
    await run('CREATE TABLE run_a (id int);\nBEGIN;\nINSERT INTO run_a VALUES (1);\n', { mode: 'statements' })
    expect(await rowsOf('run_a')).toEqual([])
  })
})

describe('runSqlFile: psql lines', () => {
  it('skips \\restrict and \\unrestrict', async () => {
    const result = await run('\\restrict abc\nCREATE TABLE run_a (id int);\n\\unrestrict abc\n')
    expect(result).toMatchObject({ statements: 1, failed: 0, outcome: 'completed' })
  })

  it('stops at any other psql command, naming its line', async () => {
    for (const mode of ['transaction', 'statements'] as const) {
      const result = await run('CREATE TABLE run_a (id int);\n\\connect other\nCREATE TABLE run_b (id int);\n', { mode, continueOnError: true })
      expect(result).toMatchObject({
        outcome: 'failed', failed: 1,
        errors: [{ line: 2, message: "Line 2: \\connect isn't supported. Run the file on the database it's for, without its \\connect lines." }],
      })
      expect(await tableExists('public.run_b')).toBe(false)
    }
    expect(await tableExists('public.run_a')).toBe(true)
    expect((await run('\\set ON_ERROR_STOP on\n')).errors[0].message).toBe("Line 1: \\set isn't supported. Run the file without its \\set lines.")
  })
})

describe('runSqlFile: COPY … FROM stdin', () => {
  const copy = (rows: string[], head = 'COPY public.run_copy (id, amount, note) FROM stdin;') => `${head}\n${rows.join('\n')}\n\\.\n`
  const manyRows = (count: number, bad?: number) =>
    Array.from({ length: count }, (_, i) => `${i + 1}\t${i + 1 === bad ? '12,5' : `${i}.5`}\tnote ${i + 1}`)

  it('loads rows with and without a column list, NULL apart from empty text', async () => {
    const result = await run(`${copy(['1\t\\N\t', '2\t2.50\t\\N'])}${copy(['3\t3\tthree\\tx'], 'COPY run_copy FROM stdin;')}`)
    expect(result).toMatchObject({ statements: 2, failed: 0, outcome: 'completed', progress: { line: 6 } })
    expect(await rowsOf('run_copy')).toEqual(['(1,,"")', '(2,2.50,)', '(3,3.00,"three\tx")'])
  })

  it('keeps the file\'s ids for an ALWAYS identity column, and leaves a generated column out', async () => {
    await run(copy(['7\tx', '9\t\\N'], 'COPY run_ident FROM stdin;'))
    expect(await rowsOf('run_ident')).toEqual(['(7,x,X)', '(9,,)'])
    const listed = await run(copy(['1\tx\tX'], 'COPY run_ident (id, label, shout) FROM stdin;'))
    expect(listed.errors).toEqual([{ line: 1, message: 'Line 1: column "shout" is a generated column, which COPY can\'t load' }])
  })

  it('names the line and column of a bad value, and changes nothing in one transaction', async () => {
    const result = await run(`INSERT INTO run_copy VALUES (1000, 1, 'kept?');\n${copy(manyRows(120, 105))}`)
    expect(result).toMatchObject({
      outcome: 'failed', failed: 1, statements: 1,
      errors: [{ line: 107, message: 'Line 107, column "amount": invalid input syntax for type numeric: "12,5"' }],
    })
    expect(await rowsOf('run_copy')).toEqual([])
  })

  it('refuses a wrong number of fields with its line', async () => {
    const result = await run(copy(['1\t2']))
    expect(result.errors).toEqual([{ line: 2, message: 'Line 2: COPY data has 2 fields; the table has 3 columns' }])
  })

  it('loads a COPY all or nothing, statement by statement, and goes on after its data', async () => {
    const content = `INSERT INTO run_copy VALUES (1000, 1, 'kept');\n${copy(manyRows(120, 105))}INSERT INTO run_copy VALUES (1001, 2, 'after');\n`
    const stopped = await run(content, { mode: 'statements' })
    expect(stopped).toMatchObject({ outcome: 'failed', statements: 1, failed: 1 })
    expect(await rowsOf('run_copy')).toEqual(['(1000,1.00,kept)'])

    await withDb((db) => db`DELETE FROM run_copy`)
    const continued = await run(content, { mode: 'statements', continueOnError: true })
    expect(continued).toMatchObject({ outcome: 'completed', statements: 2, failed: 1, errors: [{ line: 107 }] })
    expect(await rowsOf('run_copy')).toEqual(['(1000,1.00,kept)', '(1001,2.00,after)'])
  })

  it("loads under a savepoint inside the file's own transaction", async () => {
    const content = `BEGIN;\nINSERT INTO run_copy VALUES (1000, 1, 'kept');\n${copy(['1\tx\tbad'])}${copy(['2\t2\tgood'])}COMMIT;\n`
    const result = await run(content, { mode: 'statements', continueOnError: true })
    expect(result).toMatchObject({ outcome: 'completed', statements: 4, failed: 1 })
    expect(await rowsOf('run_copy')).toEqual(['(1000,1.00,kept)', '(2,2.00,good)'])
  })

  it('refuses a CSV COPY and a COPY … TO STDOUT with their lines', async () => {
    const csv = await run(`SELECT 1;\nCOPY run_copy FROM stdin WITH (FORMAT csv);\n1,2,x\n\\.\n`, { mode: 'statements', continueOnError: true })
    expect(csv).toMatchObject({ outcome: 'failed', errors: [{ line: 2, message: 'Line 2: COPY … FROM stdin is supported only in text format without options, as pg_dump writes it.' }] })
    const out = await run('COPY run_copy TO STDOUT;\n', { mode: 'statements', continueOnError: true })
    expect(out).toMatchObject({ outcome: 'failed', errors: [{ line: 1, message: "Line 1: COPY … TO STDOUT isn't supported in a SQL file." }] })
  })

  it('skips the data of a COPY that fails, when continuing past errors', async () => {
    const result = await run(`COPY nowhere FROM stdin;\n1\tSELECT 1;\n\\.\nINSERT INTO run_copy VALUES (1, 1, 'x');\n`, { mode: 'statements', continueOnError: true })
    expect(result).toMatchObject({ outcome: 'completed', statements: 1, failed: 1, errors: [{ line: 1, message: 'Line 1: relation "nowhere" does not exist' }] })
  })
})

describe('runSqlFile: permissions', () => {
  it('stops at the first statement needing a permission the callback refuses, before it runs', async () => {
    const asked: [string[], number][] = []
    const checkPermissions = (permissions: Set<Permission>, line: number) => {
      asked.push([[...permissions].sort(), line])
      if (permissions.has('ddl')) throw new Error(`no ddl for line ${line}`)
    }
    const content = "INSERT INTO run_copy VALUES (1, 1, 'x');\nCOPY run_copy FROM stdin;\n2\t2\ty\n\\.\nCREATE TABLE run_a (id int);\n"
    const err = await failure(run(content, { mode: 'statements', checkPermissions }))
    expect(err.message).toBe('no ddl for line 5')
    expect(asked).toEqual([[['write'], 1], [['write'], 2], [['ddl'], 5]])
    expect(await tableExists('public.run_a')).toBe(false)
    expect(await rowsOf('run_copy')).toEqual(['(1,1.00,x)', '(2,2.00,y)'])

    await withDb((db) => db`DELETE FROM run_copy`)
    await failure(run(content, { checkPermissions }))
    expect(await rowsOf('run_copy')).toEqual([])
  })

  it("asks admin for a statement the parser can't read, then lets Postgres answer", async () => {
    const asked: string[][] = []
    const result = await run('SELEC 1;\n', { checkPermissions: (permissions) => void asked.push([...permissions]) })
    expect(asked).toEqual([['admin']])
    expect(result.errors).toEqual([{ line: 1, message: 'Line 1: syntax error at or near "SELEC"' }])
  })
})

describe('runSqlFile: search_path', () => {
  it("starts with the editor's schema, and a SET in the file holds for what follows", async () => {
    await withDb((db) => db.unsafe('CREATE SCHEMA run_s; CREATE SCHEMA other_s'))
    await run('CREATE TABLE in_editor (id int);\nSET search_path TO other_s;\nCREATE TABLE in_other (id int);\n', { searchPath: 'run_s, public' })
    expect(await tableExists('run_s.in_editor')).toBe(true)
    expect(await tableExists('other_s.in_other')).toBe(true)
  })
})

// pg_dump 17 and later write SET transaction_timeout = 0, which a 16 server doesn't have. PGlite
// is 17, so made-up names stand in for it here; sql-files-roundtrip.test.ts runs the real case.
describe("runSqlFile: a SET of a setting the server doesn't have", () => {
  afterEach(async () => {
    await withDb((db) => db.unsafe('RESET statement_timeout; RESET myapp.flag')) // PGlite keeps one session for every client
  })

  const content = `SET statement_timeout = '7s';
SET no_such_setting = 0;
SET myapp.flag = 'x';
CREATE TABLE run_a (timeout text, flag text);
SET No_Such_Setting TO 1;
SET LOCAL no_such_local = 1;
SET SESSION no_such_default TO DEFAULT;
INSERT INTO run_a VALUES (current_setting('statement_timeout'), current_setting('myapp.flag'));
`

  it.each(['transaction', 'statements'] as const)('is skipped and reported; the rest runs, a custom setting included, %s mode', async (mode) => {
    const result = await run(content, { mode })
    expect(result).toMatchObject({
      statements: 4, failed: 0, errors: [], outcome: 'completed',
      skipped: [
        { line: 2, setting: 'no_such_setting' },
        { line: 5, setting: 'no_such_setting' },
        { line: 6, setting: 'no_such_local' },
        { line: 7, setting: 'no_such_default' },
      ],
    })
    expect(await rowsOf('run_a')).toEqual(['(7s,x)'])
  })

  it('leaves the transaction as it was: a SET TRANSACTION after the check still works', async () => {
    const statements = "SET statement_timeout = 0;\nSET no_such_setting = 0;\nSET TRANSACTION ISOLATION LEVEL REPEATABLE READ;\nCREATE TABLE run_a AS SELECT current_setting('transaction_isolation') AS isolation;\n"
    expect(await run(statements)).toMatchObject({ statements: 3, failed: 0, outcome: 'completed', skipped: [{ line: 2, setting: 'no_such_setting' }] })
    expect(await rowsOf('run_a')).toEqual(['("repeatable read")'])

    await withDb((db) => db.unsafe('DROP TABLE run_a'))
    const own = await run(`BEGIN;\n${statements}COMMIT;\n`, { mode: 'statements' })
    expect(own).toMatchObject({ statements: 5, failed: 0, outcome: 'completed', skipped: [{ line: 3, setting: 'no_such_setting' }] })
    expect(await rowsOf('run_a')).toEqual(['("repeatable read")'])
  })
})

describe('runSqlFile: cancel', () => {
  const content = 'CREATE TABLE run_a (id int);\nCREATE TABLE run_b (id int);\nCREATE TABLE run_after (id int);\n'

  it('stops between statements: one transaction changes nothing; statement by statement, what ran stays', async () => {
    for (const mode of ['transaction', 'statements'] as const) {
      const controller = new AbortController()
      const err = await failure(run(content, { mode, signal: controller.signal, onProgress: () => controller.abort() }))
      expect(err).toBeInstanceOf(RunCancelledError)
      expect(await tableExists('public.run_a')).toBe(mode === 'statements')
      expect(await tableExists('public.run_b')).toBe(false)
    }
  })

  it('stops between COPY batches, and the COPY changes nothing', async () => {
    // every batch is reported, so the first one after the INSERT cancels the run
    let now = 0
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 1000))
    const rows = Array.from({ length: 200 }, (_, i) => `${i + 1}\t1\tx`)
    const copyContent = `INSERT INTO run_copy VALUES (1000, 1, 'kept');\nCOPY run_copy FROM stdin;\n${rows.join('\n')}\n\\.\n`
    for (const mode of ['transaction', 'statements'] as const) {
      const controller = new AbortController()
      const progress = { statements: 0, failed: 0, bytesRead: 0, line: 0 }
      const onProgress = () => { if (progress.line > 2) controller.abort() }
      expect(await failure(run(copyContent, { mode, signal: controller.signal, progress, onProgress }))).toBeInstanceOf(RunCancelledError)
      expect(progress.line).toBeLessThan(200)
      expect(await rowsOf('run_copy')).toEqual(mode === 'statements' ? ['(1000,1.00,kept)'] : [])
    }
  })

  it('refuses to start when already cancelled', async () => {
    const controller = new AbortController()
    controller.abort()
    expect(await failure(run(content, { signal: controller.signal }))).toBeInstanceOf(RunCancelledError)
    expect(await tableExists('public.run_a')).toBe(false)
  })
})

describe('runSqlFile: what the file gets wrong', () => {
  it('stops at bytes that are not UTF-8, naming their line', async () => {
    const content = Buffer.concat([Buffer.from("CREATE TABLE run_a (id int);\nSELECT 'caf"), Buffer.from([0xe9]), Buffer.from("';\n")])
    const result = await run(content, { mode: 'statements' })
    expect(result).toMatchObject({ outcome: 'failed', statements: 0, errors: [{ line: 2, message: "Line 2: this file isn't UTF-8 text" }] })
    expect(await tableExists('public.run_a')).toBe(false)
  })

  it('stops at a statement over the limit, naming its line', async () => {
    const result = await run('CREATE TABLE run_a (id int);\nSELECT 12345678901234567890123456789;\n', { mode: 'statements', maxStatementLength: 28 })
    expect(result).toMatchObject({ outcome: 'failed', statements: 1, errors: [{ line: 2, message: 'Line 2: this statement is longer than 28 characters' }] })
  })

  it('stops at a quote the file never closes', async () => {
    const result = await run("CREATE TABLE run_a (id int);\nSELECT 'abc;\n", { mode: 'statements', continueOnError: true })
    expect(result).toMatchObject({ outcome: 'failed', errors: [{ line: 2 }] })
  })
})
