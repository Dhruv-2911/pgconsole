import { mkdtemp, rm, writeFile } from 'fs/promises'
import { randomBytes } from 'crypto'
import os from 'os'
import path from 'path'
import postgres from 'postgres'
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { Code, ConnectError, type HandlerContext } from '@connectrpc/connect'
import type { PartialMessage } from '@bufbuild/protobuf'
import { GetAuditLogEntriesRequest, GetColumnsRequest, ImportFromFileRequest, PreviewImportFileRequest, type ImportFromFileResponse } from '../src/gen/query_pb'
// server/connect.ts registers the services as it loads, and query-service imports it: load it first.
import '../server/connect'
import { queryServiceHandlers } from '../server/services/query-service'
import { importFile, inBatches, previewImport, ImportCancelledError, type ImportColumn, type ImportMode } from '../server/lib/import-file'
import { createExportFileRegistry, exportToFile, setExportFileRegistry, setImportFileRegistry, IMPORT_TOKEN_TTL_MS, type ExportFileRegistry } from '../server/lib/export-file'
import { loadConfigFromString } from '../server/lib/config'
import { clearAuditEventsForTest, listAuditEvents } from '../server/lib/audit'
import { ImportFileError, type ImportFormat, type ImportRow } from '../server/lib/import/types'
import { startDemoDatabase, stopDemoDatabase } from '../server/lib/demo'
import { createWriter } from '../src/lib/export/formats'
import type { ExportColumn } from '../src/lib/export/types'

// PGlite crashes on a statement of more than about 1,000 rows, so batches stay small here.
const LIMITS = { rows: 50, bytes: 64_000 }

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

const details = () => ({ host: '127.0.0.1', port, database: 'postgres', username: 'postgres', password: undefined, sslMode: 'disable' })

const rowsOf = (table: string) =>
  withDb(async (db) => (await db.unsafe(`SELECT t::text AS row FROM ${table} t ORDER BY t::text COLLATE "C"`)).map((r) => r.row as string))

const tableExists = (name: string) => withDb(async (db) => (await db`SELECT to_regclass(${name}) IS NOT NULL AS found`)[0].found as boolean)

async function file(name: string, content: string | Uint8Array): Promise<string> {
  const filePath = path.join(tmp, name)
  await writeFile(filePath, content)
  return filePath
}

// A file made by one of the export writers.
function written(format: 'csv' | 'tsv' | 'json' | 'xlsx', columns: ExportColumn[], rows: (string | null)[][]): Uint8Array {
  const writer = createWriter(format, columns, { schema: 'public', table: 'sheet' }, { quoteEmptyText: true })
  return Buffer.concat([writer.begin(), ...rows.map((row) => writer.row(row)), writer.end()].map((part) => Buffer.from(part)))
}

const formatOf = (filePath: string) => path.extname(filePath).slice(1) as ImportFormat

function runImport(filePath: string, request: {
  table: string
  columns: ImportColumn[]
  create?: boolean
  mode?: ImportMode
  header?: boolean
  signal?: AbortSignal
  progress?: { rows: number }
  batchLimits?: { rows: number; bytes: number }
}) {
  return importFile({
    details: details(),
    appUser: 'guest',
    filePath,
    options: { format: formatOf(filePath), header: request.header ?? true },
    target: { schema: 'public', table: request.table, create: request.create ?? false },
    mode: request.mode ?? 'append',
    columns: request.columns,
    signal: request.signal ?? new AbortController().signal,
    progress: request.progress ?? { rows: 0 },
    onProgress: () => {},
    batchLimits: request.batchLimits ?? LIMITS,
  })
}

const failure = (promise: Promise<unknown>) => promise.then(() => { throw new Error('expected the import to fail') }, (err: unknown) => err as Error)

// id, amount, note in the file; the table's columns in another order.
const ORDER_COLUMNS: ImportColumn[] = [{ name: 'id', fileColumn: 0 }, { name: 'amount', fileColumn: 1 }, { name: 'note', fileColumn: 2 }]

beforeAll(async () => {
  port = await startDemoDatabase()
  await withDb((db) => db.unsafe(`
    CREATE TABLE public.exp_sample (id int4 PRIMARY KEY, n numeric, f float8, b bool, j jsonb, t text, d date, x bytea, arr int4[]);
    INSERT INTO public.exp_sample
    SELECT g,
      CASE WHEN g % 7 = 0 THEN NULL ELSE '123456789012345678901234567890.5'::numeric + g END,
      g / 3.0::float8,
      CASE WHEN g % 11 = 0 THEN NULL ELSE g % 2 = 0 END,
      jsonb_build_object('g', g, 's', 'a"b'),
      CASE g % 5 WHEN 0 THEN NULL WHEN 1 THEN '=1+1' WHEN 2 THEN 'comma, "quote"' WHEN 3 THEN E'line\\nbreak' ELSE 'plain ' || g END,
      date '2026-01-01' + g,
      decode('00ff', 'hex'),
      ARRAY[g, g + 1]
    FROM generate_series(1, 200) g;
    CREATE TABLE public.exp_copy (LIKE public.exp_sample);
  `))
}, 120_000)

afterAll(async () => {
  await stopDemoDatabase()
})

beforeEach(async () => {
  await loadConfigFromString(connectionToml())
  registry = createExportFileRegistry(Date.now, IMPORT_TOKEN_TTL_MS)
  setImportFileRegistry(registry)
  clearAuditEventsForTest()
  tmp = await mkdtemp(path.join(os.tmpdir(), 'pgconsole-import-'))
  await withDb((db) => db.unsafe(`
    DROP TABLE IF EXISTS public.imp_orders, public.imp_ident, public.imp_plain, public.imp_new;
    CREATE TABLE public.imp_orders (created date DEFAULT '2026-01-01', note text DEFAULT 'none', amount numeric(12,2), id int4 PRIMARY KEY);
    INSERT INTO public.imp_orders (id, amount, note) VALUES (1, 10, 'old one'), (2, 20, 'old two');
    CREATE TABLE public.imp_ident (id int4 GENERATED ALWAYS AS IDENTITY PRIMARY KEY, label text, shout text GENERATED ALWAYS AS (upper(label)) STORED);
    CREATE TABLE public.imp_plain (a text, b text);
  `))
})

afterEach(async () => {
  setImportFileRegistry(undefined)
  setExportFileRegistry(undefined)
  await rm(tmp, { recursive: true, force: true })
})

describe('previewImport', () => {
  it('gives the columns with guessed types, the first 20 rows and the detected delimiter', async () => {
    const lines = ['id;amount;note;day', ...Array.from({ length: 30 }, (_, i) => `${i + 1};${i + 0.5};"n ${i}";2026-12-${String((i % 28) + 1).padStart(2, '0')}`)]
    const preview = await previewImport(await file('p.csv', lines.join('\n')), { format: 'csv', header: true })
    expect(preview.columns).toEqual([
      { name: 'id', type: 'bigint' },
      { name: 'amount', type: 'numeric' },
      { name: 'note', type: 'text' },
      { name: 'day', type: 'date' },
    ])
    expect(preview.rows).toHaveLength(20)
    expect(preview.rows[0]).toEqual(['1', '0.5', 'n 0', '2026-12-01'])
    expect(preview.delimiter).toBe(';')
    expect(preview.sheets).toEqual([])
  })

  it('gives an Excel file\'s sheet names, and NULL apart from empty text', async () => {
    const columns: ExportColumn[] = [{ name: 'id', category: 'integer' }, { name: 'ok', category: 'boolean' }]
    const excel = await previewImport(await file('p.xlsx', written('xlsx', columns, [['1', 't'], ['2', null]])), { format: 'xlsx', header: true })
    expect(excel).toEqual({ columns: [{ name: 'id', type: 'bigint' }, { name: 'ok', type: 'boolean' }], rows: [['1', 'true'], ['2', null]], sheets: ['sheet'], delimiter: undefined })

    const json = await previewImport(await file('p.json', '[{"a": "", "b": null}]'), { format: 'json', header: true })
    expect(json.rows).toEqual([['', null]])
  })

  it('stops with the file\'s own problem', async () => {
    await expect(previewImport(await file('bad.csv', 'a,b\n1,2\n3\n'), { format: 'csv', header: true }))
      .rejects.toThrow(new ImportFileError('Row 3 has 1 field; the header has 2', 3))
  })
})

describe('importFile into an existing table', () => {
  const CSV = 'id,amount,note\n2,22.5,new two\n3,30,\n4,40,""\n'

  it('Append adds the file\'s rows; unmatched columns get their defaults', async () => {
    const result = await runImport(await file('a.csv', 'id,amount\n3,30\n4,\n'), { table: 'imp_orders', columns: ORDER_COLUMNS.slice(0, 2) })
    expect(result).toEqual({ rows: 2 })
    expect(await rowsOf('imp_orders')).toEqual([
      '(2026-01-01,"old one",10.00,1)',
      '(2026-01-01,"old two",20.00,2)',
      '(2026-01-01,none,,4)',
      '(2026-01-01,none,30.00,3)',
    ])
  })

  it('Replace leaves exactly the file\'s rows, NULL and empty text kept apart', async () => {
    await runImport(await file('r.csv', CSV), { table: 'imp_orders', columns: ORDER_COLUMNS, mode: 'replace' })
    expect(await rowsOf('imp_orders')).toEqual(['(2026-01-01,"",40.00,4)', '(2026-01-01,"new two",22.50,2)', '(2026-01-01,,30.00,3)'])
  })

  it('Upsert updates the rows whose key is in the file and adds the rest', async () => {
    await runImport(await file('u.csv', CSV), { table: 'imp_orders', columns: ORDER_COLUMNS, mode: 'upsert' })
    expect(await rowsOf('imp_orders')).toEqual([
      '(2026-01-01,"",40.00,4)',
      '(2026-01-01,"new two",22.50,2)',
      '(2026-01-01,"old one",10.00,1)',
      '(2026-01-01,,30.00,3)',
    ])
  })

  it('Upsert with only the key matched adds the new keys and leaves the rest', async () => {
    await runImport(await file('k.csv', 'id\n2\n5\n'), { table: 'imp_orders', columns: [{ name: 'id', fileColumn: 0 }], mode: 'upsert' })
    expect(await rowsOf('imp_orders')).toEqual(['(2026-01-01,"old one",10.00,1)', '(2026-01-01,"old two",20.00,2)', '(2026-01-01,none,,5)'])
  })

  it('refuses Upsert without the primary key matched, or on a table without one', async () => {
    const csv = await file('nokey.csv', 'amount,a\n1,x\n')
    const message = "Upsert needs the table's primary key, with every key column matched"
    await expect(runImport(csv, { table: 'imp_orders', columns: [{ name: 'amount', fileColumn: 0 }], mode: 'upsert' })).rejects.toThrow(message)
    await expect(runImport(csv, { table: 'imp_plain', columns: [{ name: 'a', fileColumn: 1 }], mode: 'upsert' })).rejects.toThrow(message)
  })

  it('keeps the file\'s ids for a GENERATED ALWAYS identity column', async () => {
    await runImport(await file('i.csv', 'id,label\n7,x\n9,y\n'), { table: 'imp_ident', columns: [{ name: 'id', fileColumn: 0 }, { name: 'label', fileColumn: 1 }] })
    expect(await rowsOf('imp_ident')).toEqual(['(7,x,X)', '(9,y,Y)'])
  })

  it('refuses a generated column, a column the table lacks, and a file column the file lacks', async () => {
    const csv = await file('g.csv', 'label,shout\nx,y\n')
    await expect(runImport(csv, { table: 'imp_ident', columns: [{ name: 'shout', fileColumn: 1 }] }))
      .rejects.toThrow('Column "shout" is generated, so it can\'t take values from the file')
    await expect(runImport(csv, { table: 'imp_ident', columns: [{ name: 'nope', fileColumn: 0 }] }))
      .rejects.toThrow('public.imp_ident has no column "nope"')
    await expect(runImport(csv, { table: 'imp_ident', columns: [{ name: 'label', fileColumn: 2 }] }))
      .rejects.toThrow('The file has no column 3')
    await expect(runImport(csv, { table: 'nowhere', columns: [{ name: 'label', fileColumn: 0 }] }))
      .rejects.toThrow('There is no table public.nowhere')
    await expect(runImport(csv, { table: 'imp_ident', columns: [] })).rejects.toThrow('Choose at least one column to import')
  })
})

describe('importFile into a new table', () => {
  it('creates the table with the given names and types', async () => {
    const csv = await file('n.csv', 'id,price,when\n1,2.50,2026-12-22 10:00:00+00\n2,,2026-12-23 11:00:00+00\n')
    await runImport(csv, {
      table: 'imp_new',
      create: true,
      columns: [{ name: 'ID', fileColumn: 0, type: 'bigint' }, { name: 'price', fileColumn: 1, type: 'numeric(10, 2)' }, { name: 'at', fileColumn: 2, type: 'timestamptz' }],
    })
    const types = await withDb((db) => db`
      SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type FROM pg_attribute a
      WHERE a.attrelid = 'public.imp_new'::regclass AND a.attnum > 0 ORDER BY a.attnum`)
    expect(types).toEqual([{ name: 'ID', type: 'bigint' }, { name: 'price', type: 'numeric(10,2)' }, { name: 'at', type: 'timestamp with time zone' }])
    expect(await withDb(async (db) => (await db`SELECT "ID", price::text, at = '2026-12-22 10:00:00+00' AS first FROM public.imp_new ORDER BY 1`)))
      .toEqual([{ ID: '1', price: '2.50', first: true }, { ID: '2', price: null, first: false }])
  })

  it('leaves no table behind when a value is refused', async () => {
    const csv = await file('nb.csv', 'id\n1\nx\n')
    const err = await failure(runImport(csv, { table: 'imp_new', create: true, columns: [{ name: 'id', fileColumn: 0, type: 'int' }] }))
    expect(err.message).toBe('Row 3, column "id": invalid input syntax for type integer: "x". To keep such values, choose the type text for "id".')
    expect(await tableExists('public.imp_new')).toBe(false)
  })

  it.each([['int DEFAULT 1'], ['int) , (d int'], ['text; DROP TABLE public.imp_orders'], ['int NOT NULL'], ['text COLLATE "C"'], ['int GENERATED ALWAYS AS (1) STORED'], ['']])(
    'refuses %j as a type name', async (type) => {
      const csv = await file('t.csv', 'id\n1\n')
      await expect(runImport(csv, { table: 'imp_new', create: true, columns: [{ name: 'id', fileColumn: 0, type }] }))
        .rejects.toThrow(`"${type}" isn't a type name`)
      expect(await tableExists('public.imp_new')).toBe(false)
    })

  it('refuses a column without a name', async () => {
    const csv = await file('nn.csv', 'id\n1\n')
    await expect(runImport(csv, { table: 'imp_new', create: true, columns: [{ name: ' ', fileColumn: 0, type: 'int' }] }))
      .rejects.toThrow('Column 1 needs a name')
  })
})

describe('importFile: round trip', () => {
  it.each([['csv'], ['tsv'], ['json'], ['xlsx']] as const)('a table exported to %s imports into an empty copy with the same rows', async (format) => {
    const filePath = path.join(tmp, `exp_sample.${format}`)
    await exportToFile({
      details: details(),
      appUser: 'guest',
      source: { kind: 'table', schema: 'public', table: 'exp_sample' },
      format,
      filePath,
      signal: new AbortController().signal,
      progress: { rows: 0 },
      onProgress: () => {},
    })
    const names = ['id', 'n', 'f', 'b', 'j', 't', 'd', 'x', 'arr']
    const result = await runImport(filePath, { table: 'exp_copy', mode: 'replace', columns: names.map((name, i) => ({ name, fileColumn: i })) })
    expect(result).toEqual({ rows: 200 })
    expect(await rowsOf('exp_copy')).toEqual(await rowsOf('exp_sample'))
  })
})

describe('importFile: a value Postgres refuses', () => {
  const columns: ExportColumn[] = [{ name: 'id', category: 'integer' }, { name: 'amount', category: 'text' }, { name: 'note', category: 'text' }]
  const values = [['3', '1.5', 'a'], ['4', '2', 'b'], ['5', '12,5', 'c'], ['6', '3', 'd']]

  it.each([
    // A quoted line break makes the CSV's rows start on lines 2, 4, 5 and 6.
    ['csv', 'id,amount,note\n3,1.5,"a\nb"\n4,2,b\n5,"12,5",c\n6,3,d\n', 5],
    ['xlsx', written('xlsx', columns, values), 4],
    ['json', written('json', columns, values), 3],
  ] as const)('names the row as the %s file has it, and the column; the table is unchanged', async (format, content, row) => {
    const err = await failure(runImport(await file(`bad.${format}`, content), { table: 'imp_orders', columns: ORDER_COLUMNS, batchLimits: { rows: 2, bytes: 64_000 } }))
    expect(err).toBeInstanceOf(ImportFileError)
    expect(err.message).toBe(`Row ${row}, column "amount": invalid input syntax for type numeric: "12,5"`)
    expect(await rowsOf('imp_orders')).toEqual(['(2026-01-01,"old one",10.00,1)', '(2026-01-01,"old two",20.00,2)'])
  })

  it('names the column of a NULL the table refuses, and the row of a duplicate key', async () => {
    const nullId = await failure(runImport(await file('null.csv', 'id,amount,note\n3,1,a\n,2,b\n'), { table: 'imp_orders', columns: ORDER_COLUMNS }))
    expect(nullId.message).toBe('Row 3, column "id": null value in column "id" of relation "imp_orders" violates not-null constraint')

    const twice = await failure(runImport(await file('dup.csv', 'id,amount,note\n3,1,a\n1,2,b\n'), { table: 'imp_orders', columns: ORDER_COLUMNS }))
    expect(twice.message).toBe('Row 3: duplicate key value violates unique constraint "imp_orders_pkey"')
  })

  it('gives the batch\'s rows when no single row fails, as with an Upsert key twice in one batch', async () => {
    const csv = await file('twice.csv', 'id,amount,note\n3,1,a\n7,2,b\n3,3,c\n')
    const err = await failure(runImport(csv, { table: 'imp_orders', columns: ORDER_COLUMNS, mode: 'upsert' }))
    expect(err.message).toBe('Rows 2–4: ON CONFLICT DO UPDATE command cannot affect row a second time')
    expect(await rowsOf('imp_orders')).toEqual(['(2026-01-01,"old one",10.00,1)', '(2026-01-01,"old two",20.00,2)'])
  })

  it('stops at a row the file itself gets wrong, after earlier batches, and rolls them back', async () => {
    const csv = await file('short.csv', 'id,amount,note\n3,1,a\n4,2,b\n5,3,c\n6,4\n')
    const err = await failure(runImport(csv, { table: 'imp_orders', columns: ORDER_COLUMNS, mode: 'replace', batchLimits: { rows: 2, bytes: 64_000 } }))
    expect(err.message).toBe('Row 5 has 2 fields; the header has 3')
    expect(await rowsOf('imp_orders')).toEqual(['(2026-01-01,"old one",10.00,1)', '(2026-01-01,"old two",20.00,2)'])
  })
})

describe('importFile: cancel', () => {
  it('rolls back between batches, and the database is usable afterwards', async () => {
    const lines = ['id,amount,note', ...Array.from({ length: 100 }, (_, i) => `${i + 10},${i},n`)]
    const csv = await file('many.csv', lines.join('\n'))
    const controller = new AbortController()
    let rows = 0
    const progress = {
      get rows() { return rows },
      set rows(value: number) { rows = value; if (value >= 20) controller.abort() },
    }
    const err = await failure(runImport(csv, { table: 'imp_orders', columns: ORDER_COLUMNS, mode: 'replace', signal: controller.signal, progress, batchLimits: { rows: 10, bytes: 64_000 } }))
    expect(err).toBeInstanceOf(ImportCancelledError)
    expect(rows).toBe(20)
    expect(await rowsOf('imp_orders')).toEqual(['(2026-01-01,"old one",10.00,1)', '(2026-01-01,"old two",20.00,2)'])

    await runImport(csv, { table: 'imp_orders', columns: ORDER_COLUMNS, mode: 'replace' })
    expect(await rowsOf('imp_orders')).toHaveLength(100)
  })

  it('leaves no new table behind when cancelled between batches', async () => {
    const csv = await file('new.csv', ['id', ...Array.from({ length: 50 }, (_, i) => String(i))].join('\n'))
    const controller = new AbortController()
    let rows = 0
    const progress = {
      get rows() { return rows },
      set rows(value: number) { rows = value; controller.abort() },
    }
    const err = await failure(runImport(csv, { table: 'imp_new', create: true, columns: [{ name: 'id', fileColumn: 0, type: 'int' }], signal: controller.signal, progress, batchLimits: { rows: 10, bytes: 64_000 } }))
    expect(err).toBeInstanceOf(ImportCancelledError)
    expect(rows).toBe(10)
    expect(await tableExists('public.imp_new')).toBe(false)
  })

  it('refuses to start when already cancelled, and creates no table', async () => {
    const controller = new AbortController()
    controller.abort()
    const err = await failure(runImport(await file('c.csv', 'id\n1\n'), { table: 'imp_new', create: true, columns: [{ name: 'id', fileColumn: 0, type: 'int' }], signal: controller.signal }))
    expect(err).toBeInstanceOf(ImportCancelledError)
    expect(await tableExists('public.imp_new')).toBe(false)
  })
})

describe('inBatches', () => {
  async function* rowsFrom(values: string[]): AsyncGenerator<ImportRow> {
    for (const [i, value] of values.entries()) yield { row: i + 1, values: [value, null] }
  }
  const sizes = async (values: string[], limits: { rows: number; bytes: number }) => {
    const out: number[] = []
    for await (const batch of inBatches(rowsFrom(values), limits)) out.push(batch.length)
    return out
  }

  it('ends a batch at the row limit', async () => {
    expect(await sizes(['a', 'b', 'c', 'd', 'e'], { rows: 2, bytes: 1000 })).toEqual([2, 2, 1])
  })

  it('ends a batch once its values reach the byte limit', async () => {
    expect(await sizes(['aaaa', 'bbbb', 'cc', 'dd', 'eeee', 'f'], { rows: 100, bytes: 8 })).toEqual([2, 3, 1])
  })

  it('puts a row bigger than the byte limit in a batch of its own', async () => {
    expect(await sizes(['dddddddddddd', 'a', 'b'], { rows: 100, bytes: 8 })).toEqual([1, 2])
  })

  it('gives no batch for no rows', async () => {
    expect(await sizes([], { rows: 2, bytes: 8 })).toEqual([])
  })
})

// ---- Through the RPCs

const GUEST = { email: 'guest', name: 'Guest' }
const ALICE = { email: 'alice@example.com', name: 'Alice' }
const CSV_OPTIONS = { format: 'csv', header: true }

function context(signal: AbortSignal, user = GUEST): HandlerContext {
  return { values: new Map([['user', user]]), signal } as unknown as HandlerContext
}

// A token for a file, as the desktop app's Open dialog would send it.
function choose(filePath: string, files: ExportFileRegistry = registry): string {
  const token = randomBytes(32).toString('base64url')
  files.add(token, filePath)
  return token
}

async function rpcPreview(req: PartialMessage<PreviewImportFileRequest>, user = GUEST) {
  return await queryServiceHandlers.previewImportFile!(new PreviewImportFileRequest(req), context(new AbortController().signal, user))
}

async function rpcImport(
  req: PartialMessage<ImportFromFileRequest>,
  options: { signal?: AbortSignal; user?: typeof GUEST; onResponse?: (res: PartialMessage<ImportFromFileResponse>) => void } = {},
) {
  const responses: PartialMessage<ImportFromFileResponse>[] = []
  const stream = queryServiceHandlers.importFromFile!(new ImportFromFileRequest(req), context(options.signal ?? new AbortController().signal, options.user))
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

const ORDERS = { connectionId: 'pg', options: CSV_OPTIONS, schema: 'public', table: 'imp_orders', mode: 'append', columns: ORDER_COLUMNS }
const FILE_GONE = 'The file chosen for this import is no longer available; choose the file again'
const bigCsv = () => ['id,amount,note', ...Array.from({ length: 30_000 }, (_, i) => `${i + 10},${i % 1000}.5,note ${i}`)].join('\n')

describe('PreviewImportFile', () => {
  it('returns the columns, guessed types, rows with NULL apart from empty text, and the delimiter; the token stays', async () => {
    const token = choose(await file('p.csv', 'id;note\n1;""\n2;\n'))
    const expected = {
      columns: [{ name: 'id', type: 'bigint' }, { name: 'note', type: 'text' }],
      rows: [{ values: [{ text: '1' }, { text: '' }] }, { values: [{ text: '2' }, { text: undefined }] }],
      sheets: [],
      delimiter: ';',
    }
    expect(await rpcPreview({ connectionId: 'pg', fileToken: token, options: CSV_OPTIONS })).toEqual(expected)
    expect(await rpcPreview({ connectionId: 'pg', fileToken: token, options: CSV_OPTIONS })).toEqual(expected)
  })

  it('returns an Excel file\'s sheets', async () => {
    const token = choose(await file('p.xlsx', written('xlsx', [{ name: 'id', category: 'integer' }], [['1']])))
    expect(await rpcPreview({ connectionId: 'pg', fileToken: token, options: { format: 'xlsx', header: true } }))
      .toMatchObject({ columns: [{ name: 'id', type: 'bigint' }], sheets: ['sheet'], delimiter: '' })
  })

  it('gives the file\'s problem as it is', async () => {
    const token = choose(await file('bad.csv', 'a,b\n1\n'))
    const err = await rpcFailure(rpcPreview({ connectionId: 'pg', fileToken: token, options: CSV_OPTIONS }))
    expect(err.code).toBe(Code.InvalidArgument)
    expect(err.rawMessage).toBe('Row 2 has 1 field; the header has 2')
  })
})

describe('ImportFromFile', () => {
  it('streams progress, then the count; the token works once', async () => {
    const token = choose(await file('big.csv', bigCsv()))
    const responses = await rpcImport({ ...ORDERS, fileToken: token })
    expect(responses.at(-1)).toEqual({ rows: 30_000n, done: true })
    const progress = responses.slice(0, -1).map((res) => res.rows as bigint)
    expect(progress.length).toBeGreaterThan(0)
    expect(progress).toEqual([...progress].sort((a, b) => (a < b ? -1 : 1)))
    expect(await rowsOf('imp_orders')).toHaveLength(30_002)

    const again = await rpcFailure(rpcImport({ ...ORDERS, fileToken: token }))
    expect(again.code).toBe(Code.NotFound)
    expect(again.rawMessage).toBe(FILE_GONE)
  }, 60_000)

  it('creates a new table', async () => {
    const token = choose(await file('n.json', '[{"id": 1, "tags": ["a"]}, {"id": 2, "tags": null}]'))
    await rpcImport({
      connectionId: 'pg', fileToken: token, options: { format: 'json' }, schema: 'public', table: 'imp_new', createTable: true,
      columns: [{ name: 'id', fileColumn: 0, type: 'bigint' }, { name: 'tags', fileColumn: 1, type: 'jsonb' }],
    })
    expect(await rowsOf('imp_new')).toEqual(['(1,"[""a""]")', '(2,)'])
  })

  it('refuses unknown and expired tokens, and an export\'s token', async () => {
    const filePath = await file('t.csv', 'id\n3\n')
    for (const err of [
      await rpcFailure(rpcPreview({ connectionId: 'pg', fileToken: 'unknown', options: CSV_OPTIONS })),
      await rpcFailure(rpcImport({ ...ORDERS, fileToken: 'unknown' })),
    ]) {
      expect(err.code).toBe(Code.NotFound)
      expect(err.rawMessage).toBe(FILE_GONE)
    }

    let now = 0
    const clocked = createExportFileRegistry(() => now, IMPORT_TOKEN_TTL_MS)
    setImportFileRegistry(clocked)
    const token = choose(filePath, clocked)
    now = IMPORT_TOKEN_TTL_MS
    expect(await rpcPreview({ connectionId: 'pg', fileToken: token, options: CSV_OPTIONS })).toMatchObject({ columns: [{ name: 'id' }] })
    now += 1
    expect((await rpcFailure(rpcPreview({ connectionId: 'pg', fileToken: token, options: CSV_OPTIONS }))).code).toBe(Code.NotFound)

    const exports = createExportFileRegistry()
    setExportFileRegistry(exports)
    expect((await rpcFailure(rpcImport({ ...ORDERS, fileToken: choose(filePath, exports) }))).code).toBe(Code.NotFound)
  })

  it('is refused outside the desktop app', async () => {
    const token = choose(await file('d.csv', 'id\n3\n'))
    setImportFileRegistry(undefined)
    for (const err of [
      await rpcFailure(rpcPreview({ connectionId: 'pg', fileToken: token, options: CSV_OPTIONS })),
      await rpcFailure(rpcImport({ ...ORDERS, fileToken: token })),
    ]) {
      expect(err.code).toBe(Code.FailedPrecondition)
      expect(err.rawMessage).toBe('Importing a file is only available in the desktop app')
    }
  })

  it('refuses an unknown format or mode', async () => {
    const token = choose(await file('f.csv', 'id\n3\n'))
    expect((await rpcFailure(rpcImport({ ...ORDERS, fileToken: token, options: { format: 'xml' } }))).code).toBe(Code.InvalidArgument)
    expect((await rpcFailure(rpcImport({ ...ORDERS, fileToken: token, mode: 'merge' }))).code).toBe(Code.InvalidArgument)
    expect(registry.peek(token)).toBeDefined()
  })
})

describe('GetColumns, for the import dialog', () => {
  it('says which columns are generated, so the dialog leaves them out', async () => {
    const { columns } = await queryServiceHandlers.getColumns!(
      new GetColumnsRequest({ connectionId: 'pg', schema: 'public', table: 'imp_ident' }), context(new AbortController().signal))
    expect(columns?.map((c) => [c.name, c.isPrimaryKey, c.isGenerated])).toEqual([['id', true, false], ['label', false, false], ['shout', false, true]])
  })
})

describe('ImportFromFile: permissions', () => {
  async function asAlice(permissions: string) {
    await loadConfigFromString(connectionToml(`
[auth]
jwt_secret = "test-secret-key-at-least-32-characters-long"

[[users]]
email = "alice@example.com"
password = "pw"

[[iam]]
connection = "pg"
permissions = ${permissions}
members = ["user:alice@example.com"]
`))
  }

  it('refuses a user without write before anything changes, and keeps the token', async () => {
    await asAlice('["read"]')
    const filePath = await file('w.csv', 'id,amount,note\n3,1,a\n')
    const token = choose(filePath)
    for (const err of [
      await rpcFailure(rpcPreview({ connectionId: 'pg', fileToken: token, options: CSV_OPTIONS }, ALICE)),
      await rpcFailure(rpcImport({ ...ORDERS, fileToken: token, mode: 'replace' }, { user: ALICE })),
    ]) {
      expect(err.code).toBe(Code.PermissionDenied)
      expect(err.rawMessage).toContain("'write'")
    }
    expect(registry.peek(token)).toBe(filePath)
    expect(await rowsOf('imp_orders')).toEqual(['(2026-01-01,"old one",10.00,1)', '(2026-01-01,"old two",20.00,2)'])
  })

  it('needs ddl too for a new table', async () => {
    await asAlice('["read", "write"]')
    const token = choose(await file('ddl.csv', 'id\n1\n'))
    const err = await rpcFailure(rpcImport({
      connectionId: 'pg', fileToken: token, options: CSV_OPTIONS, schema: 'public', table: 'imp_new', createTable: true,
      columns: [{ name: 'id', fileColumn: 0, type: 'int' }],
    }, { user: ALICE }))
    expect(err.code).toBe(Code.PermissionDenied)
    expect(err.rawMessage).toContain("'ddl'")
    expect(await tableExists('public.imp_new')).toBe(false)
    expect(registry.peek(token)).toBeDefined()
  })
})

describe('ImportFromFile: audit', () => {
  it('records each completed, failed and cancelled import', async () => {
    await rpcImport({ ...ORDERS, fileToken: choose(await file('done.csv', 'id,amount,note\n3,1,a\n4,2,b\n')) })
    await rpcFailure(rpcImport({ ...ORDERS, fileToken: choose(await file('failed.csv', 'id,amount,note\n5,1,a\n6,"12,5",b\n')), mode: 'upsert' }))
    const controller = new AbortController()
    const cancelled = await rpcFailure(rpcImport(
      { ...ORDERS, fileToken: choose(await file('cancelled.csv', bigCsv())), mode: 'replace' },
      { signal: controller.signal, onResponse: () => controller.abort() },
    ))
    expect(cancelled.code).toBe(Code.Canceled)

    const events = listAuditEvents('pg', 10).reverse()
    expect(events).toHaveLength(3)
    expect(events[0]).toMatchObject({
      action: 'data.import', actor: 'guest', connection: 'pg', database: 'postgres', table: 'public.imp_orders',
      mode: 'append', format: 'csv', file: 'done.csv', row_count: 2, outcome: 'completed', success: true,
    })
    expect(events[1]).toMatchObject({
      mode: 'upsert', file: 'failed.csv', row_count: 0, outcome: 'failed', success: false,
      error: 'Row 3, column "amount": invalid input syntax for type numeric: "12,5"',
    })
    expect(events[2]).toMatchObject({ mode: 'replace', file: 'cancelled.csv', outcome: 'cancelled', success: false })
    expect(await rowsOf('imp_orders')).toHaveLength(4)

    const { entries } = await queryServiceHandlers.getAuditLogEntries!(new GetAuditLogEntriesRequest({ connectionId: 'pg' }), context(new AbortController().signal))
    expect(entries?.at(-1)).toMatchObject({ action: 'data.import', sql: 'append public.imp_orders from done.csv', rowCount: 2, format: 'csv', success: true })
  }, 60_000)
})

