import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createWriter, type ExportFormat } from '../src/lib/export/formats'
import { categoryForOid, categoryForTypeName, type ExportColumn } from '../src/lib/export/types'
import { serializeExport, serializeExportBatches, serializeExportBytes, type ExportFormat as GridExportFormat } from '../src/lib/export-csv'

// Runs a writer over rows and returns the whole output as text.
function write(format: ExportFormat, columns: ExportColumn[], rows: unknown[][], target?: { schema: string; table: string }): string {
  const writer = createWriter(format, columns, target)
  const decoder = new TextDecoder()
  return [writer.begin(), ...rows.map((row) => writer.row(row)), writer.end()].map((chunk) => decoder.decode(chunk)).join('')
}

// Values as Postgres prints them, with each column's category: what the server reads.
const typed: ExportColumn[] = [
  { name: 'id', category: 'integer' },
  { name: 'note', category: 'text' },
  { name: 'n', category: 'numeric' },
  { name: 'f', category: 'float' },
  { name: 'ok', category: 'boolean' },
  { name: 'j', category: 'json' },
]
const typedRows: unknown[][] = [
  ['-5', '=cmd', '123456789012345678901234567890.123', 'NaN', 't', '{"k": [1, 2]}'],
  ['2', null, null, '1.5', 'f', null],
  ['3', 'line\nbreak, "quoted" | naïve 日本 🐘', '0', '-Infinity', null, '"=x"'],
]

describe('categories', () => {
  it('maps built-in type OIDs, and anything else to text', () => {
    expect([20, 21, 23, 26].map(categoryForOid)).toEqual(['integer', 'integer', 'integer', 'integer'])
    expect([700, 701, 1700, 16, 114, 3802].map(categoryForOid)).toEqual(['float', 'float', 'numeric', 'boolean', 'json', 'json'])
    expect([25, 1043, 1184, 17, 1007, 790, 0].map(categoryForOid)).toEqual(Array(7).fill('text'))
  })

  it("maps the grid's type names, arrays to text", () => {
    expect(['int2', 'int4', 'int8', 'float8', 'numeric', 'bool', 'jsonb', 'json'].map(categoryForTypeName))
      .toEqual(['integer', 'integer', 'integer', 'float', 'numeric', 'boolean', 'json', 'json'])
    expect(['text', '_int4', 'timestamptz', 'bytea', 'unknown', ''].map(categoryForTypeName)).toEqual(Array(6).fill('text'))
  })
})

describe('CSV and TSV', () => {
  it('guards text columns only, and writes NULL as empty', () => {
    expect(write('csv', typed, typedRows)).toBe([
      'id,note,n,f,ok,j',
      `-5,'=cmd,123456789012345678901234567890.123,NaN,t,"{""k"": [1, 2]}"`,
      '2,,,1.5,f,',
      `3,"line\nbreak, ""quoted"" | naïve 日本 🐘",0,-Infinity,,"""=x"""`,
    ].join('\r\n'))
  })

  it('writes TSV with tabs', () => {
    expect(write('tsv', typed.slice(0, 3), [typedRows[1]])).toBe('id\tnote\tn\r\n2\t\t')
  })

  it('writes empty text as "" for a file export, so it differs from NULL, as COPY does', () => {
    const columns = typed.slice(0, 2)
    const decoder = new TextDecoder()
    for (const [format, separator] of [['csv', ','], ['tsv', '\t']] as const) {
      const writer = createWriter(format, columns, undefined, { quoteEmptyText: true })
      const text = [writer.begin(), writer.row(['1', null]), writer.row(['2', '']), writer.end()].map((c) => decoder.decode(c)).join('')
      expect(text).toBe(`id${separator}note\r\n1${separator}\r\n2${separator}""`)
    }
  })

  it('ends an empty export with a line break after the header, as before', () => {
    expect(write('csv', typed.slice(0, 2), [])).toBe('id,note\r\n')
  })
})

describe('JSON', () => {
  it('writes numbers, booleans and json as JSON, and everything else as strings', () => {
    expect(JSON.parse(write('json', typed, typedRows))).toEqual([
      { id: -5, note: '=cmd', n: Number('123456789012345678901234567890.123'), f: 'NaN', ok: true, j: { k: [1, 2] } },
      { id: 2, note: null, n: null, f: 1.5, ok: false, j: null },
      { id: 3, note: 'line\nbreak, "quoted" | naïve 日本 🐘', n: 0, f: '-Infinity', ok: null, j: '=x' },
    ])
  })

  it('keeps every digit of a numeric', () => {
    expect(write('json', [typed[2]], [[typedRows[0][2]]])).toContain('"n": 123456789012345678901234567890.123')
  })

  it('renames repeated column names', () => {
    const columns: ExportColumn[] = [{ name: 'id', category: 'integer' }, { name: 'id', category: 'integer' }, { name: 'id_2', category: 'text' }, { name: 'id', category: 'integer' }]
    expect(Object.keys(JSON.parse(write('json', columns, [['1', '2', 'x', '3']]))[0])).toEqual(['id', 'id_3', 'id_2', 'id_4'])
  })

  it('writes an empty array when there are no rows', () => {
    expect(write('json', typed, [])).toBe('[]\n')
  })
})

describe('Markdown', () => {
  it('writes NULL as null, and escapes pipes and newlines', () => {
    expect(write('markdown', typed.slice(0, 2), [typedRows[1], typedRows[2]])).toBe([
      '| id | note |',
      '| --- | --- |',
      '| 2 | null |',
      '| 3 | line break, "quoted" \\| naïve 日本 🐘 |',
      '',
    ].join('\n'))
  })
})

describe('SQL INSERT', () => {
  it('writes one statement per row, with quoted names and literals', () => {
    const columns: ExportColumn[] = [...typed, { name: 'we"ird', category: 'text' }]
    expect(write('sql', columns, [[...typedRows[0], "it's"], [...typedRows[1], null]], { schema: 'public', table: 'or"ders' })).toBe([
      `INSERT INTO "public"."or""ders" ("id", "note", "n", "f", "ok", "j", "we""ird") VALUES (-5, '=cmd', 123456789012345678901234567890.123, 'NaN', true, '{"k": [1, 2]}', 'it''s');`,
      `INSERT INTO "public"."or""ders" ("id", "note", "n", "f", "ok", "j", "we""ird") VALUES (2, NULL, NULL, 1.5, false, NULL, NULL);`,
      '',
    ].join('\n'))
  })

  it('needs a table to insert into', () => {
    expect(() => createWriter('sql', typed)).toThrow()
  })

  describe('run into a real database', () => {
    let db: PGlite
    beforeAll(async () => {
      db = await PGlite.create()
      await db.exec(`
        CREATE TABLE src (id int, n numeric, f float8, t text, b bytea, j jsonb, a int[], ts timestamptz, ok bool);
        INSERT INTO src VALUES
          (1, 123456789012345678901234567890.123, 'NaN', E'it''s\\na "test" | naïve 日本 🐘', '\\x00ff', '{"k": [1, 2], "s": "x''y"}', '{1,2}', '2026-12-22 10:00:00+05:30', true),
          (2, NULL, -1.5e-7, '', NULL, 'null', '{}', NULL, false),
          (3, -0.5, 'Infinity', NULL, '\\x', '[]', NULL, '1999-01-08 04:05:06+00', NULL);
        CREATE TABLE dst (LIKE src);
      `)
    })
    afterAll(() => db.close())

    it('gives back the same rows', async () => {
      const asText = 'SELECT id::text, n::text, f::text, t::text, b::text, j::text, a::text, ts::text, ok::text FROM'
      const source = await db.query<Record<string, string | null>>(`${asText} src ORDER BY id`)
      const columns: ExportColumn[] = [
        { name: 'id', category: 'integer' }, { name: 'n', category: 'numeric' }, { name: 'f', category: 'float' },
        { name: 't', category: 'text' }, { name: 'b', category: 'text' }, { name: 'j', category: 'json' },
        { name: 'a', category: 'text' }, { name: 'ts', category: 'text' }, { name: 'ok', category: 'boolean' },
      ]
      const rows = source.rows.map((row) => columns.map((column) => row[column.name]))
      await db.exec(write('sql', columns, rows, { schema: 'public', table: 'dst' }))
      const copied = await db.query(`${asText} dst ORDER BY id`)
      expect(copied.rows).toEqual(source.rows)
    })
  })
})

describe('streaming', () => {
  it("returns each row's bytes from row(), and keeps nothing", () => {
    const writer = createWriter('csv', typed.slice(0, 2))
    const decoder = new TextDecoder()
    writer.begin()
    expect(decoder.decode(writer.row(['1', 'a']))).toBe('\r\n1,a')
    expect(decoder.decode(writer.row(['2', 'b']))).toBe('\r\n2,b')
    expect(decoder.decode(writer.end())).toBe('')
  })
})

describe("the grid's export", () => {
  const columns = [{ name: 'id' }, { name: 'name' }]

  it('is unchanged for an empty result', () => {
    expect(serializeExport(columns, [], 'csv')).toBe('id,name\r\n')
    expect(serializeExport(columns, [], 'tsv')).toBe('id\tname\r\n')
    expect(serializeExport(columns, [], 'json')).toBe('[]\n')
    expect(serializeExport(columns, [], 'markdown')).toBe('| id | name |\n| --- | --- |\n')
  })

  it('is unchanged for empty, null and quoted values', () => {
    expect(serializeExport([{ name: 'a' }], [{ a: '' }, { a: null }], 'csv')).toBe('a\r\n\r\n')
    expect(serializeExport([{ name: 'a' }], [{ a: ' x ' }, { a: 'a,b' }, { a: 'q"q' }], 'csv')).toBe('a\r\n" x "\r\n"a,b"\r\n"q""q"')
  })

  it('writes rows that come in batches (a result the backend kept) as it writes them all at once', async () => {
    const gridColumns = [{ name: 'id', type: 'int4' }, { name: 'note', type: 'text' }, { name: 'ok', type: 'bool' }]
    const values = [['1', 'a,b', 'true'], ['2', '', 'false'], ['3', '=x', ''], ['4', 'line\nbreak', 'true']]
    const objects = values.map(([id, note, ok]) => ({ id, note, ok }))
    async function* batches() {
      yield values.slice(0, 3)
      yield []
      yield values.slice(3)
    }
    for (const format of ['csv', 'tsv', 'json', 'markdown', 'xlsx'] as GridExportFormat[]) {
      const { parts, rows } = await serializeExportBatches(gridColumns, batches(), format)
      expect(rows).toBe(4)
      expect(Buffer.concat(parts).equals(Buffer.from(serializeExportBytes(gridColumns, objects, format))), format).toBe(true)
    }
  })
})
