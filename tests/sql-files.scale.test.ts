// A 1 GB dump (CREATE TABLE and COPY … FROM stdin with 10,000,000 rows of mixed types) run in
// one transaction, measuring this process's memory. Run it against a scratch server that lets
// user postgres log in without a password:
// PGCONSOLE_SCALE_TEST=1 PGCONSOLE_SCALE_PG_PORT=55480 pnpm vitest run tests/sql-files.scale.test.ts
// The file is written by a child process, so the memory measured is the run's.
import { spawn } from 'child_process'
import { mkdtemp, rm, stat } from 'fs/promises'
import os from 'os'
import path from 'path'
import postgres from 'postgres'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { runSqlFile } from '../server/lib/sql-file/run'

const ROWS = 10_000_000
const MAX_GROWTH_MB = 200
const port = Number(process.env.PGCONSOLE_SCALE_PG_PORT ?? 5432)
const details = { host: '127.0.0.1', port, database: 'postgres', username: 'postgres', password: undefined, sslMode: 'disable' }

// About 107 bytes a row: numbers, text with an escaped tab, a timestamp, a boolean, an array, NULLs.
const WRITE_DUMP = `
import { createWriteStream } from 'fs'
import { once } from 'events'
const [file, rows] = [process.argv[1], Number(process.argv[2])]
const out = createWriteStream(file)
const write = async (text) => { if (!out.write(text)) await once(out, 'drain') }
await write('SET client_encoding = \\'UTF8\\';\\n\\\\restrict scale\\n\\nCREATE TABLE public.scale_run (id bigint PRIMARY KEY, name text, amount numeric(12,2), created timestamptz, active boolean, tags text[], note text);\\n\\nCOPY public.scale_run (id, name, amount, created, active, tags, note) FROM stdin;\\n')
const created = (i) => new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString().replace('T', ' ').slice(0, 19)
let chunk = ''
for (let i = 1; i <= rows; i++) {
  chunk += i + '\\tcustomer ' + i + '\\\\tnumber\\t' + (i * 1.25).toFixed(2) + '\\t' + created(i) + '+00\\t' + (i % 3 === 0 ? 't' : 'f') + '\\t{a,b,' + (i % 10) + '}\\t' + (i % 7 === 0 ? '\\\\N' : 'a note of some length for row ' + i) + '\\n'
  if (chunk.length > 1 << 20) { await write(chunk); chunk = '' }
}
await write(chunk + '\\\\.\\n\\n\\\\unrestrict scale\\n')
out.end()
await once(out, 'close')
`

let tmp: string
const file = () => path.join(tmp, 'big.sql')

async function withDb<T>(fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres({ ...details, ssl: false, max: 1, onnotice: () => {} })
  try {
    return await fn(sql)
  } finally {
    await sql.end()
  }
}

beforeAll(async () => {
  if (!process.env.PGCONSOLE_SCALE_TEST) return
  await withDb((db) => db.unsafe('DROP TABLE IF EXISTS public.scale_run'))
  tmp = await mkdtemp(path.join(os.tmpdir(), 'pgconsole-run-scale-'))
  const writer = spawn(process.execPath, ['--input-type=module', '-e', WRITE_DUMP, file(), String(ROWS)], { stdio: 'inherit' })
  const code = await new Promise((resolve) => writer.on('exit', resolve))
  if (code !== 0) throw new Error(`writing the dump exited with ${code}`)
}, 600_000)

afterAll(async () => {
  if (!process.env.PGCONSOLE_SCALE_TEST) return
  await withDb((db) => db.unsafe('DROP TABLE IF EXISTS public.scale_run'))
  if (tmp) await rm(tmp, { recursive: true, force: true })
})

describe.skipIf(!process.env.PGCONSOLE_SCALE_TEST)('running a 1 GB dump', () => {
  it('loads 10,000,000 COPY rows in one transaction with memory growth under 200 MB', async () => {
    const { size } = await stat(file())
    expect(size).toBeGreaterThan(1_000_000_000)
    const before = process.memoryUsage().rss
    let peak = before
    const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss) }, 50)
    const started = Date.now()
    const progress = { statements: 0, failed: 0, bytesRead: 0, line: 0 }
    const result = await runSqlFile({
      details, appUser: 'scale-test', filePath: file(), mode: 'transaction', continueOnError: false, searchPath: 'public',
      signal: new AbortController().signal, progress, onProgress: () => {}, checkPermissions: () => {},
    })
    clearInterval(sampler)
    peak = Math.max(peak, process.memoryUsage().rss)
    const growthMb = (peak - before) / 2 ** 20
    const seconds = (Date.now() - started) / 1000
    console.log(`${ROWS} rows, ${(size / 2 ** 20).toFixed(0)} MB file, ${seconds.toFixed(1)} s (${Math.round(ROWS / seconds)} rows/s), RSS ${(before / 2 ** 20).toFixed(0)} → peak ${(peak / 2 ** 20).toFixed(0)} MB (growth ${growthMb.toFixed(0)} MB)`)

    expect(result).toEqual({ statements: 3, failed: 0, errors: [], outcome: 'completed' })
    expect(progress.bytesRead).toBe(size)
    expect(growthMb).toBeLessThan(MAX_GROWTH_MB)
    const [check] = await withDb((db) => db.unsafe(`
      SELECT count(*)::int AS n, sum(amount)::text AS total, count(*) FILTER (WHERE note IS NULL)::int AS nulls,
        (max(created) AT TIME ZONE 'UTC')::text AS last, min(name) AS first_name
      FROM public.scale_run`))
    expect(check).toEqual({ n: ROWS, total: ((1.25 * ROWS * (ROWS + 1)) / 2).toFixed(2), nulls: Math.floor(ROWS / 7), last: '2026-04-26 17:46:40', first_name: 'customer 1\tnumber' })
  }, 1_800_000)
})
