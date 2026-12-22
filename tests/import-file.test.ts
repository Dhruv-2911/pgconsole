import { mkdtemp, rm, writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import postgres from 'postgres'
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { importFile, inBatches, previewImport, ImportCancelledError, type ImportColumn, type ImportMode } from '../server/lib/import-file'
import { exportToFile } from '../server/lib/export-file'
import { ImportFileError, type ImportFormat, type ImportRow } from '../server/lib/import/types'
import { startDemoDatabase, stopDemoDatabase } from '../server/lib/demo'
import { createWriter } from '../src/lib/export/formats'
import type { ExportColumn } from '../src/lib/export/types'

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
    expect(err.message).toBe('Row 3, column "id": invalid input syntax for type integer: "x"')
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
