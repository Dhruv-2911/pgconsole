import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { decodeCopyLine } from '../server/lib/sql-file/copy-text'
import { SqlLexer } from '../server/lib/sql-file/lexer'

const values = (text: string, columns: number) => decodeCopyLine(text, 7, columns).values
const failure = (text: string, columns: number) => {
  try {
    decodeCopyLine(text, 7, columns)
  } catch (err) {
    return (err as Error).message
  }
  throw new Error('expected the line to be refused')
}

describe('decodeCopyLine', () => {
  it('splits fields at tabs and numbers the row by its line', () => {
    expect(decodeCopyLine('1\tx y\t', 12, 3)).toEqual({ row: 12, values: ['1', 'x y', ''] })
  })

  it('decodes each escape, and any other character after a backslash as itself', () => {
    expect(values('\\b\\f\\n\\r\\t\\v\\\\\t\\q\\"\\.\\é', 2)).toEqual(['\b\f\n\r\t\v\\', 'q".é'])
  })

  it('keeps NULL (\\N), the text \\N (\\\\N) and empty text apart', () => {
    expect(values('\\N\t\\\\N\t\t\\Nx', 4)).toEqual([null, '\\N', '', 'Nx'])
  })

  it('takes an escaped tab as text, not as a field end', () => {
    expect(values('a\\\tb\tc', 2)).toEqual(['a\tb', 'c'])
  })

  it('puts octal and \\x escapes together into UTF-8 characters', () => {
    expect(values('caf\\303\\251\t\\xe2\\x9c\\x93\t\\360\\237\\230\\200!\t\\101\\1011\\x41\\x4g\\xg', 4))
      .toEqual(['café', '✓', '😀!', 'AA1A\x04gxg'])
  })

  it('refuses escapes that are not UTF-8, naming the line', () => {
    expect(failure('ok\t\\377', 2)).toBe("Line 7: COPY data isn't UTF-8 text")
    expect(failure('\\303x', 1)).toBe("Line 7: COPY data isn't UTF-8 text")
    expect(failure('\\xc3', 1)).toBe("Line 7: COPY data isn't UTF-8 text")
  })

  it('refuses a wrong number of fields, and a backslash at the line\'s end', () => {
    expect(failure('1\t2\t3', 4)).toBe('Line 7: COPY data has 3 fields; the table has 4 columns')
    expect(failure('1\t2', 1)).toBe('Line 7: COPY data has 2 fields; the table has 1 column')
    expect(failure('', 2)).toBe('Line 7: COPY data has 1 field; the table has 2 columns')
    expect(failure('a\\', 1)).toBe('Line 7: a line of COPY data ends with a backslash')
  })

  it('reads data with CRLF line ends, which the lexer removes', () => {
    const lexer = new SqlLexer()
    lexer.push('COPY t FROM stdin;\r\na\t\\N\r\n\\.\r\n')
    lexer.end()
    expect(lexer.next()).toMatchObject({ kind: 'statement' })
    lexer.startCopyData()
    const line = lexer.next()
    expect(line).toEqual({ kind: 'copyLine', text: 'a\t\\N', line: 2 })
    expect(line?.kind === 'copyLine' && decodeCopyLine(line.text, line.line, 2)).toEqual({ row: 2, values: ['a', null] })
    expect(lexer.next()).toEqual({ kind: 'copyEnd', line: 3 })
  })
})

describe('decodeCopyLine: what COPY TO STDOUT writes', () => {
  let db: PGlite

  beforeAll(async () => {
    db = new PGlite()
    // The export tests' all-types sample, and text with what COPY escapes
    await db.exec(`
      CREATE TABLE exp_sample (id int4 PRIMARY KEY, n numeric, f float8, b bool, j jsonb, t text, d date, x bytea, arr int4[]);
      INSERT INTO exp_sample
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
      INSERT INTO exp_sample (id, t, j) VALUES
        (201, E'tab\\there\\\\back\\rCR ✓ 😀 \\\\N', '{"emoji": "😀", "tab": "a\\tb"}'),
        (202, '', '[]'),
        (203, E'\\\\.', 'null');
    `)
  })

  afterAll(async () => {
    await db.close()
  })

  // ::text, except for booleans: their cast gives true and false, COPY their output t and f
  it("decodes each row to its columns' text values", async () => {
    const copied = await db.query(`COPY exp_sample TO '/dev/blob'`)
    const lines = (await copied.blob!.text()).split('\n')
    expect(lines.pop()).toBe('')
    const decoded = lines.map((line, i) => decodeCopyLine(line, i + 1, 9).values).sort((a, b) => Number(a[0]) - Number(b[0]))
    const { rows } = await db.query<string[]>(
      'SELECT id::text, n::text, f::text, boolout(b)::text, j::text, t::text, d::text, x::text, arr::text FROM exp_sample ORDER BY exp_sample.id', [], { rowMode: 'array' })
    expect(decoded).toHaveLength(203)
    expect(decoded).toEqual(rows)
  })
})
