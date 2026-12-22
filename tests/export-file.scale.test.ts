// 1,000,000 rows to CSV and to Excel, measuring this process's memory. Run it with
// PGCONSOLE_SCALE_TEST=1 pnpm vitest run tests/export-file.scale.test.ts
// The database (PGlite) runs in a child process, so the memory measured is the export's.
import { spawn, type ChildProcess } from 'child_process'
import { mkdtemp, open, rm, stat } from 'fs/promises'
import { createReadStream } from 'fs'
import os from 'os'
import path from 'path'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { exportToFile } from '../server/lib/export-file'
import type { ExportFormat } from '../src/lib/export/formats'

const ROWS = 1_000_000
const MAX_GROWTH_MB = 200

const DATABASE = `
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
const db = await PGlite.create()
await db.exec(\`
  CREATE TABLE big (id int4 PRIMARY KEY, name text, amount numeric(12,2), created timestamptz, active bool, tags jsonb);
  INSERT INTO big SELECT g, 'customer ' || g, g * 1.25, timestamptz '2026-01-01' + g * interval '1 minute', g % 3 = 0,
    jsonb_build_object('n', g) FROM generate_series(1, ${ROWS}) g;
\`)
const server = new PGLiteSocketServer({ db, port: 0 })
server.addEventListener('listening', (e) => console.log('PORT ' + e.detail.port))
await server.start()
`

let database: ChildProcess
let port: number
let tmp: string

beforeAll(async () => {
  if (!process.env.PGCONSOLE_SCALE_TEST) return
  tmp = await mkdtemp(path.join(os.tmpdir(), 'pgconsole-scale-'))
  database = spawn(process.execPath, ['--input-type=module', '-e', DATABASE], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'inherit'] })
  port = await new Promise<number>((resolve, reject) => {
    database.stdout!.on('data', (chunk: Buffer) => {
      const match = /PORT (\d+)/.exec(chunk.toString())
      if (match) resolve(Number(match[1]))
    })
    database.on('exit', (code) => reject(new Error(`the database exited with ${code}`)))
  })
}, 300_000)

afterAll(async () => {
  database?.kill()
  if (tmp) await rm(tmp, { recursive: true, force: true })
})

async function exportBig(format: ExportFormat, name: string, rows = { rows: 0 }) {
  return exportToFile({
    details: { host: '127.0.0.1', port, database: 'postgres', username: 'postgres', password: undefined, sslMode: 'disable' },
    appUser: 'scale-test',
    source: { kind: 'table', schema: 'public', table: 'big' },
    format,
    filePath: path.join(tmp, name),
    signal: new AbortController().signal,
    progress: rows,
    onProgress: () => {},
  })
}

async function countLines(filePath: string): Promise<number> {
  let lines = 1
  for await (const chunk of createReadStream(filePath)) {
    for (const byte of chunk as Buffer) if (byte === 0x0a) lines++
  }
  return lines
}

describe.skipIf(!process.env.PGCONSOLE_SCALE_TEST)('exporting 1,000,000 rows', () => {
  it.each([
    ['csv', 'big.csv'],
    ['xlsx', 'big.xlsx'],
  ] as const)('writes %s with memory growth under 200 MB', async (format, name) => {
    const before = process.memoryUsage().rss
    let peak = before
    const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss) }, 50)
    const started = Date.now()

    const result = await exportBig(format, name)

    clearInterval(sampler)
    peak = Math.max(peak, process.memoryUsage().rss)
    const growthMb = (peak - before) / 2 ** 20
    const { size } = await stat(path.join(tmp, name))
    console.log(`${format}: ${result.rows} rows, ${(size / 2 ** 20).toFixed(1)} MB file, ${((Date.now() - started) / 1000).toFixed(1)} s, RSS ${(before / 2 ** 20).toFixed(0)} → peak ${(peak / 2 ** 20).toFixed(0)} MB (growth ${growthMb.toFixed(0)} MB)`)
    expect(result.rows).toBe(ROWS)
    expect(growthMb).toBeLessThan(MAX_GROWTH_MB)
    if (format === 'csv') {
      expect(await countLines(path.join(tmp, name))).toBe(ROWS + 1)
    } else {
      // A complete zip ends with its end-of-central-directory record.
      const file = await open(path.join(tmp, name))
      const tail = Buffer.alloc(22)
      await file.read(tail, 0, 22, size - 22)
      await file.close()
      expect(tail.readUInt32LE(0)).toBe(0x06054b50)
    }
  }, 600_000)
})
