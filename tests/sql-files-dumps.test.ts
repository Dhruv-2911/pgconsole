// Real plain dumps of tests/sql-files/objects.sql by pg_dump 16, 17, 18 and 19 (made by
// tests/sql-files/make-dumps.sh) through the lexer, the parser and the COPY decoder.
import { readFileSync } from 'fs'
import path from 'path'
import { describe, it, expect } from 'vitest'
import { SqlLexer, type SqlFileItem } from '../server/lib/sql-file/lexer'
import { decodeCopyLine } from '../server/lib/sql-file/copy-text'
import { parseSql } from '../src/lib/sql/core'

const MAJORS = [16, 17, 18, 19]

// objects.sql's rows, by table
const ROWS: Record<string, number> = {
  'app.Odd "names"; here': 2,
  'app.lines': 4,
  'app.notes': 8,
  'app.orders': 41,
  'app.people': 6,
  'public.audit_log': 53,
  'public.events_2025': 7,
  'public.events_2026': 5,
}

interface CopyStmt {
  relation?: { schemaname?: string; relname: string }
  attlist?: unknown[]
  is_from?: boolean
  filename?: string
}

interface Reading {
  items: SqlFileItem[]
  rows: Record<string, number>
  unparsed: string[] // statements @libpg-query/parser can't parse
}

// Reads a dump in pieces of the given size, as the runner will: each statement is parsed,
// and a COPY … FROM stdin switches the lexer to its data, whose lines are decoded.
async function read(text: string, size: number): Promise<Reading> {
  const lexer = new SqlLexer()
  const reading: Reading = { items: [], rows: {}, unparsed: [] }
  let at = 0
  let ended = false
  let copy: { table: string; columns: number } | undefined
  for (;;) {
    const item = lexer.next()
    if (!item) {
      if (ended) return reading
      if (at < text.length) {
        lexer.push(text.slice(at, at + size))
        at += size
      } else {
        lexer.end()
        ended = true
      }
      continue
    }
    reading.items.push(item)
    if (item.kind === 'copyLine') {
      decodeCopyLine(item.text, item.line, copy!.columns)
      reading.rows[copy!.table] = (reading.rows[copy!.table] ?? 0) + 1
    } else if (item.kind === 'statement') {
      let stmt: Record<string, unknown>
      try {
        stmt = (await parseSql(item.text)).raw.stmts[0].stmt as Record<string, unknown>
      } catch {
        reading.unparsed.push(item.text)
        continue
      }
      const copyStmt = stmt.CopyStmt as CopyStmt | undefined
      if (copyStmt?.is_from && !copyStmt.filename) {
        copy = { table: `${copyStmt.relation!.schemaname}.${copyStmt.relation!.relname}`, columns: copyStmt.attlist!.length }
        reading.rows[copy.table] = 0
        lexer.startCopyData()
      }
    }
  }
}

describe.each(MAJORS)('pg_dump %i', (major) => {
  const dump = readFileSync(path.join(__dirname, 'sql-files', `pg_dump-${major}.sql`), 'utf8')

  it('starts with \\restrict and ends with \\unrestrict, with the same key', async () => {
    const { items } = await read(dump, 65_536)
    const first = items[0]
    const last = items[items.length - 1]
    expect(first).toMatchObject({ kind: 'psql', command: 'restrict', line: 5 })
    expect(last).toMatchObject({ kind: 'psql', command: 'unrestrict' })
    expect(first.kind === 'psql' && last.kind === 'psql' && first.args === last.args && first.args.length > 20).toBe(true)
  })

  it("decodes every COPY block with its table's columns, to objects.sql's rows", async () => {
    const { rows, items } = await read(dump, 65_536)
    expect(rows).toEqual(ROWS)
    expect(items.filter((item) => item.kind === 'copyEnd')).toHaveLength(Object.keys(ROWS).length)
  })

  it('parses every other statement with @libpg-query/parser', async () => {
    const { unparsed, items } = await read(dump, 65_536)
    expect(unparsed).toEqual([])
    expect(items.filter((item) => item.kind === 'statement').length).toBeGreaterThan(80)
  })

  it('gives the same items read in pieces of 1, 7 and 65,536 characters', async () => {
    const whole = await read(dump, dump.length + 1)
    for (const size of [1, 7, 65_536]) expect(await read(dump, size), `pieces of ${size}`).toEqual(whole)
  })
})
