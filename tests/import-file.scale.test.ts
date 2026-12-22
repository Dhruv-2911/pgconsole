// 1,000,000 rows from CSV and from Excel into a real Postgres, measuring this process's
// memory; and a JSON file near the 50 MB limit, whose memory is reported. Run it against a
// scratch server that lets user postgres log in without a password:
// PGCONSOLE_SCALE_TEST=1 PGCONSOLE_SCALE_PG_PORT=55440 pnpm vitest run tests/import-file.scale.test.ts
// The files are written by a child process, so the memory measured is the import's.
import { spawn } from 'child_process'
import { mkdtemp, rm, stat } from 'fs/promises'
import os from 'os'
import path from 'path'
import postgres from 'postgres'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { importFile } from '../server/lib/import-file'
import type { ImportFormat } from '../server/lib/import/types'

const ROWS = 1_000_000
const JSON_ROWS = 480_000 // about 49 MB
const MAX_GROWTH_MB = 200
const port = Number(process.env.PGCONSOLE_SCALE_PG_PORT ?? 5432)
const details = { host: '127.0.0.1', port, database: 'postgres', username: 'postgres', password: undefined, sslMode: 'disable' }

// CSV; Excel as Excel writes it (every text in sharedStrings.xml, one per row, dates as
// serials with a date-time style); JSON objects one per line.
const WRITE_FILES = `
import { createWriteStream } from 'fs'
import { once } from 'events'
import { Zip, ZipDeflate, strToU8 } from 'fflate'
const [dir, rows, jsonRows] = [process.argv[1], Number(process.argv[2]), Number(process.argv[3])]
async function write(name, lines) {
  const out = createWriteStream(dir + '/' + name)
  for (const line of lines) if (!out.write(line)) await once(out, 'drain')
  out.end()
  await once(out, 'close')
}
const created = (i) => new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString().replace('T', ' ').slice(0, 19)
await write('big.csv', (function* () {
  yield 'id,name,amount,created,active\\n'
  for (let i = 1; i <= rows; i++) yield i + ',"customer ' + i + '",' + (i * 1.25).toFixed(2) + ',' + created(i) + ',' + (i % 3 === 0) + '\\n'
})())
await write('big.json', (function* () {
  yield '['
  for (let i = 1; i <= jsonRows; i++) yield (i > 1 ? ',\\n' : '\\n') + JSON.stringify({ id: i, name: 'customer ' + i, amount: (i * 1.25).toFixed(2), created: created(i), active: i % 3 === 0 })
  yield '\\n]\\n'
})())

const out = createWriteStream(dir + '/big.xlsx')
const zip = new Zip((err, data) => { if (err) throw err; out.write(data) })
const part = (name, text) => { const file = new ZipDeflate(name, { level: 1 }); zip.add(file); file.push(strToU8(text), true) }
const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PR = 'http://schemas.openxmlformats.org/package/2006/relationships'
part('_rels/.rels', '<Relationships xmlns="' + PR + '"><Relationship Id="rId1" Type="' + R + '/officeDocument" Target="xl/workbook.xml"/></Relationships>')
part('xl/_rels/workbook.xml.rels', '<Relationships xmlns="' + PR + '"><Relationship Id="rId1" Type="' + R + '/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="' + R + '/styles" Target="styles.xml"/><Relationship Id="rId3" Type="' + R + '/sharedStrings" Target="sharedStrings.xml"/></Relationships>')
part('xl/workbook.xml', '<workbook xmlns="' + NS + '" xmlns:r="' + R + '"><sheets><sheet name="Customers" sheetId="1" r:id="rId1"/></sheets></workbook>')
part('xl/styles.xml', '<styleSheet xmlns="' + NS + '"><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="22" applyNumberFormat="1"/></cellXfs></styleSheet>')
const sheet = new ZipDeflate('xl/worksheets/sheet1.xml', { level: 1 })
zip.add(sheet)
let chunk = '<worksheet xmlns="' + NS + '"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c><c r="E1" t="s"><v>4</v></c></row>'
for (let i = 1; i <= rows; i++) {
  const r = i + 1
  chunk += '<row r="' + r + '"><c r="A' + r + '"><v>' + i + '</v></c><c r="B' + r + '" t="s"><v>' + (4 + i) + '</v></c><c r="C' + r + '"><v>' + (i * 1.25) + '</v></c><c r="D' + r + '" s="1"><v>' + (46023 + i / 1440) + '</v></c><c r="E' + r + '" t="b"><v>' + (i % 3 === 0 ? 1 : 0) + '</v></c></row>'
  if (chunk.length > 1 << 20) { sheet.push(strToU8(chunk)); chunk = ''; if (out.writableLength > 1 << 24) await once(out, 'drain') }
}
sheet.push(strToU8(chunk + '</sheetData></worksheet>'), true)
const strings = new ZipDeflate('xl/sharedStrings.xml', { level: 1 })
zip.add(strings)
chunk = '<sst xmlns="' + NS + '"><si><t>id</t></si><si><t>name</t></si><si><t>amount</t></si><si><t>created</t></si><si><t>active</t></si>'
for (let i = 1; i <= rows; i++) {
  chunk += '<si><t>customer ' + i + '</t></si>'
  if (chunk.length > 1 << 20) { strings.push(strToU8(chunk)); chunk = ''; if (out.writableLength > 1 << 24) await once(out, 'drain') }
}
strings.push(strToU8(chunk + '</sst>'), true)
zip.end()
out.end()
await once(out, 'close')
`

let tmp: string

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
  tmp = await mkdtemp(path.join(os.tmpdir(), 'pgconsole-import-scale-'))
  const writer = spawn(process.execPath, ['--input-type=module', '-e', WRITE_FILES, tmp, String(ROWS), String(JSON_ROWS)], { cwd: process.cwd(), stdio: 'inherit' })
  const code = await new Promise((resolve) => writer.on('exit', resolve))
  if (code !== 0) throw new Error(`writing the files exited with ${code}`)
}, 600_000)

afterAll(async () => {
  if (!process.env.PGCONSOLE_SCALE_TEST) return
  await withDb((db) => db.unsafe('DROP TABLE IF EXISTS public.scale_csv, public.scale_xlsx, public.scale_json'))
  if (tmp) await rm(tmp, { recursive: true, force: true })
})

async function importBig(format: ImportFormat, table: string) {
  const before = process.memoryUsage().rss
  let peak = before
  const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss) }, 50)
  const started = Date.now()
  const file = path.join(tmp, `big.${format}`)
  const result = await importFile({
    details,
    appUser: 'scale-test',
    filePath: file,
    options: { format, header: true },
    target: { schema: 'public', table, create: true },
    mode: 'append',
    columns: [
      { name: 'id', fileColumn: 0, type: 'bigint' },
      { name: 'name', fileColumn: 1, type: 'text' },
      { name: 'amount', fileColumn: 2, type: 'numeric(12,2)' },
      { name: 'created', fileColumn: 3, type: 'timestamptz' },
      { name: 'active', fileColumn: 4, type: 'boolean' },
    ],
    signal: new AbortController().signal,
    progress: { rows: 0 },
    onProgress: () => {},
  })
  clearInterval(sampler)
  peak = Math.max(peak, process.memoryUsage().rss)
  const growthMb = (peak - before) / 2 ** 20
  const { size } = await stat(file)
  const seconds = (Date.now() - started) / 1000
  console.log(`${format}: ${result.rows} rows, ${(size / 2 ** 20).toFixed(1)} MB file, ${seconds.toFixed(1)} s (${Math.round(result.rows / seconds)} rows/s), RSS ${(before / 2 ** 20).toFixed(0)} → peak ${(peak / 2 ** 20).toFixed(0)} MB (growth ${growthMb.toFixed(0)} MB)`)
  return { rows: result.rows, growthMb }
}

describe.skipIf(!process.env.PGCONSOLE_SCALE_TEST)('importing 1,000,000 rows', () => {
  it.each([
    ['csv', 'scale_csv'],
    ['xlsx', 'scale_xlsx'],
  ] as const)('loads %s with memory growth under 200 MB', async (format, table) => {
    const { rows, growthMb } = await importBig(format, table)
    expect(rows).toBe(ROWS)
    expect(growthMb).toBeLessThan(MAX_GROWTH_MB)
    // Every file's times are local (no offset), so they read back the same in any time zone.
    const [check] = await withDb((db) => db.unsafe(`SELECT count(*)::int AS n, sum(amount)::text AS total, max(created)::timestamp::text AS last FROM public.${table}`))
    expect(check).toEqual({ n: ROWS, total: ((1.25 * ROWS * (ROWS + 1)) / 2).toFixed(2), last: '2027-11-26 10:40:00' })
  }, 600_000)

  it('reports the memory of a JSON file near the 50 MB limit', async () => {
    const { rows } = await importBig('json', 'scale_json')
    expect(rows).toBe(JSON_ROWS)
  }, 600_000)
})
