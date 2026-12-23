import { describe, it, expect } from 'vitest'
import { SqlLexer, type SqlFileItem } from '../server/lib/sql-file/lexer'

type Out = SqlFileItem | { error: string }

// Feeds the pieces as the lexer asks for text, as the runner does; a statement starting with
// COPY switches it to COPY data.
function lex(pieces: string[], maxLength?: number): Out[] {
  const lexer = new SqlLexer(maxLength)
  const out: Out[] = []
  let next = 0
  let ended = false
  try {
    for (;;) {
      const item = lexer.next()
      if (item) {
        out.push(item)
        if (item.kind === 'statement' && item.text.startsWith('COPY')) lexer.startCopyData()
      } else if (next < pieces.length) {
        lexer.push(pieces[next++])
      } else if (!ended) {
        lexer.end()
        ended = true
      } else {
        return out
      }
    }
  } catch (err) {
    out.push({ error: (err as Error).message })
    return out
  }
}

const statement = (text: string, line: number): Out => ({ kind: 'statement', text, line })
const texts = (input: string) => lex([input]).map((item) => ('text' in item ? item.text : item))

// The items of a whole input, which every way of cutting it into pieces must give too.
function items(input: string, maxLength?: number): Out[] {
  const whole = lex([input], maxLength)
  for (let at = 0; at <= input.length; at++) {
    expect(lex([input.slice(0, at), input.slice(at)], maxLength), `split at ${at}`).toEqual(whole)
  }
  expect(lex([...input], maxLength), 'one character at a time').toEqual(whole)
  return whole
}

describe('SqlLexer: quotes', () => {
  it("follows '…' with '' inside", () => {
    expect(items("SELECT 'it''s; here' AS a; SELECT 2")).toEqual([statement("SELECT 'it''s; here' AS a", 1), statement('SELECT 2', 1)])
  })

  it("follows E'…' with \\' and \\\\ inside, only when the E is a word of its own", () => {
    expect(items("SELECT E'it\\'s; \\\\', e'\\';'; SELECT 2")).toEqual([statement("SELECT E'it\\'s; \\\\', e'\\';'", 1), statement('SELECT 2', 1)])
    // date'…' ends in an e, but its quote is a plain one: the backslash escapes nothing
    expect(items("SELECT date'2026-01-01\\'; SELECT 2")).toEqual([statement("SELECT date'2026-01-01\\'", 1), statement('SELECT 2', 1)])
  })

  it('follows quoted names holding ; and ""', () => {
    expect(items('CREATE TABLE "a;""b" (x int); SELECT 1')).toEqual([statement('CREATE TABLE "a;""b" (x int)', 1), statement('SELECT 1', 1)])
  })

  it('follows dollar quotes with and without a tag, and different tags nested', () => {
    expect(items('CREATE FUNCTION f() RETURNS int AS $$ SELECT 1; $$ LANGUAGE sql; SELECT 2')).toEqual([
      statement('CREATE FUNCTION f() RETURNS int AS $$ SELECT 1; $$ LANGUAGE sql', 1),
      statement('SELECT 2', 1),
    ])
    const nested = "CREATE FUNCTION g() RETURNS void AS $fn$\nBEGIN\n  EXECUTE $q$SELECT 'x; $$'$q$;\nEND;\n$fn$ LANGUAGE plpgsql;\nSELECT 3;"
    expect(items(nested)).toEqual([statement(nested.slice(0, nested.indexOf(';\nSELECT 3')), 1), statement('SELECT 3', 6)])
  })

  it('takes neither $1 nor a$b$ for a dollar quote', () => {
    expect(items('PREPARE p AS SELECT $1; SELECT a$b$ FROM t; SELECT $2$x$')).toEqual([
      statement('PREPARE p AS SELECT $1', 1),
      statement('SELECT a$b$ FROM t', 1),
      statement('SELECT $2$x$', 1),
    ])
  })
})

describe('SqlLexer: comments, parentheses and lines', () => {
  it("ends a -- comment at its line's end, with ' and ; in it", () => {
    expect(items("SELECT 1 -- it's; not the end\n+ 1; SELECT 2")).toEqual([statement("SELECT 1 -- it's; not the end\n+ 1", 1), statement('SELECT 2', 2)])
  })

  it('follows nested /* /* */ */ comments', () => {
    expect(items("SELECT /* a /* b; ' */ c; */ 1; SELECT 2")).toEqual([statement("SELECT /* a /* b; ' */ c; */ 1", 1), statement('SELECT 2', 1)])
  })

  it('keeps a ; inside parentheses, as in CREATE RULE … DO INSTEAD (…; …)', () => {
    const rule = 'CREATE RULE r AS ON INSERT TO v DO INSTEAD (INSERT INTO a VALUES (1); INSERT INTO b VALUES (2))'
    expect(items(`${rule};\nSELECT 1`)).toEqual([statement(rule, 1), statement('SELECT 1', 2)])
  })

  it('reads several statements on one line, and a last one without a ;', () => {
    expect(items('SELECT 1; SELECT 2;SELECT 3\n')).toEqual([statement('SELECT 1', 1), statement('SELECT 2', 1), statement('SELECT 3', 1)])
  })

  it("gives each statement its first character's line, without the comments and blanks before it", () => {
    expect(items('-- header\n/* one\ntwo */\n\n  SELECT 1 /* inside */\n;\n')).toEqual([statement('SELECT 1 /* inside */', 5)])
  })

  it('gives nothing for empty statements, or for blanks and comments after the last', () => {
    expect(items(';; ;\nSELECT 1;\n-- the end\n/* really */\n')).toEqual([statement('SELECT 1', 2)])
    expect(items('')).toEqual([])
  })

  it('counts lines at \\n, so CRLF works', () => {
    expect(items('SELECT 1;\r\nSELECT\r\n2;\r\n-- c\r\nSELECT 3')).toEqual([statement('SELECT 1', 1), statement('SELECT\r\n2', 2), statement('SELECT 3', 5)])
  })
})

describe('SqlLexer: BEGIN ATOMIC', () => {
  it('keeps the ; of a function body, with CASE … END inside, as psql does', () => {
    const fn = [
      'CREATE FUNCTION public.sign_of(a integer) RETURNS text',
      '    LANGUAGE sql',
      '    BEGIN ATOMIC',
      " SELECT CASE WHEN (sign_of.a > 0) THEN 'positive'::text WHEN (sign_of.a < 0) THEN 'negative'::text ELSE 'zero'::text END AS \"case\";",
      ' SELECT 1;',
      'END',
    ].join('\n')
    expect(items(`${fn};\nSELECT 2;`)).toEqual([statement(fn, 1), statement('SELECT 2', 7)])
  })

  it('nests only in CREATE [OR REPLACE] FUNCTION or PROCEDURE, not in a plain BEGIN', () => {
    const proc = 'CREATE OR REPLACE PROCEDURE p() LANGUAGE sql BEGIN ATOMIC INSERT INTO t VALUES (1); INSERT INTO t VALUES (2); END'
    expect(texts(`${proc}; BEGIN; SELECT CASE WHEN true THEN 1 END; COMMIT;`))
      .toEqual([proc, 'BEGIN', 'SELECT CASE WHEN true THEN 1 END', 'COMMIT'])
    expect(texts("CREATE FUNCTION f() RETURNS int AS $$ BEGIN RETURN 1; END $$ LANGUAGE plpgsql; SELECT 1"))
      .toEqual(["CREATE FUNCTION f() RETURNS int AS $$ BEGIN RETURN 1; END $$ LANGUAGE plpgsql", 'SELECT 1'])
  })
})

describe('SqlLexer: psql lines', () => {
  it('gives a line beginning with \\ where a statement would start as a psql command', () => {
    expect(items('\\restrict abc123\n\nSELECT 1;\n  /* c */ \\connect  other db \r\nSELECT 2;\n\\unrestrict abc123')).toEqual([
      { kind: 'psql', command: 'restrict', args: 'abc123', line: 1 },
      statement('SELECT 1', 3),
      { kind: 'psql', command: 'connect', args: 'other db', line: 4 },
      statement('SELECT 2', 5),
      { kind: 'psql', command: 'unrestrict', args: 'abc123', line: 6 },
    ])
  })

  it('keeps a \\ inside a statement as its text', () => {
    expect(items('SELECT 2 \\ 3;\nSELECT\n\\x;')).toEqual([statement('SELECT 2 \\ 3', 1), statement('SELECT\n\\x', 2)])
  })
})

describe('SqlLexer: COPY data', () => {
  it('gives the lines after COPY … FROM stdin; up to \\., then statements again', () => {
    expect(items('COPY t (a, b) FROM stdin;\n1\tx\n\\N\t\\\\.\n\n\\.\nSELECT 1;')).toEqual([
      statement('COPY t (a, b) FROM stdin', 1),
      { kind: 'copyLine', text: '1\tx', line: 2 },
      { kind: 'copyLine', text: '\\N\t\\\\.', line: 3 },
      { kind: 'copyLine', text: '', line: 4 },
      { kind: 'copyEnd', line: 5 },
      statement('SELECT 1', 6),
    ])
  })

  it('removes CRLF line ends, and takes a last \\. without one', () => {
    expect(items('COPY t FROM stdin; \r\n1\t-- x;\r\n\\.')).toEqual([
      statement('COPY t FROM stdin', 1),
      { kind: 'copyLine', text: '1\t-- x;', line: 2 },
      { kind: 'copyEnd', line: 3 },
    ])
  })

  it('refuses text after the COPY on its line, and a file ending before \\.', () => {
    expect(items('COPY t FROM stdin; SELECT 1;\n1\n\\.\n')).toEqual([
      statement('COPY t FROM stdin', 1),
      { error: 'Line 1: COPY … FROM stdin must end its line; its data starts on the next one' },
    ])
    expect(items('SELECT 0;\nCOPY t FROM stdin;\n1\n2\n')).toEqual([
      statement('SELECT 0', 1),
      statement('COPY t FROM stdin', 2),
      { kind: 'copyLine', text: '1', line: 3 },
      { kind: 'copyLine', text: '2', line: 4 },
      { error: "Line 2: the file ends before this COPY's data does (a line \\.)" },
    ])
    expect(items('COPY t FROM stdin')).toEqual([statement('COPY t FROM stdin', 1), { error: "Line 1: the file ends before this COPY's data does (a line \\.)" }])
  })
})

describe('SqlLexer: errors', () => {
  it('names where an unclosed quote or comment starts', () => {
    expect(items("SELECT 1;\nSELECT 'abc;\n\n")).toEqual([statement('SELECT 1', 1), { error: "Line 2: a quoted string starts here and isn't closed before the end of the file" }])
    expect(items("SELECT E'\\'")).toEqual([{ error: "Line 1: a quoted string starts here and isn't closed before the end of the file" }])
    expect(items('\nSELECT "abc')).toEqual([{ error: "Line 2: a quoted name starts here and isn't closed before the end of the file" }])
    expect(items('SELECT\n$x$ abc $y$')).toEqual([{ error: "Line 2: a dollar-quoted string starts here and isn't closed before the end of the file" }])
    expect(items('SELECT 1; /* a /* b */\n')).toEqual([statement('SELECT 1', 1), { error: "Line 1: a comment starts here and isn't closed before the end of the file" }])
  })

  it('stops at a statement, psql line or COPY line longer than the limit', () => {
    expect(items('SELECT 1;\nSELECT 1234567890;', 16)).toEqual([statement('SELECT 1', 1), { error: 'Line 2: this statement is longer than 16 characters' }])
    expect(items('SELECT 1;\n\n\\restrict 0123456789\n', 16)).toEqual([statement('SELECT 1', 1), { error: 'Line 3: this line is longer than 16 characters' }])
    expect(items('COPY t FROM stdin;\n1\n0123456789abcdefgh\n\\.\n', 17)).toEqual([
      statement('COPY t FROM stdin', 1),
      { kind: 'copyLine', text: '1', line: 2 },
      { error: 'Line 3: this line is longer than 17 characters' },
    ])
    expect(new SqlLexer().next()).toBeNull()
  })
})

describe('SqlLexer: memory', () => {
  it('keeps only the text it has not returned', () => {
    const lexer = new SqlLexer()
    lexer.push('SELECT 1; SELECT 2; SEL')
    expect(lexer.next()).toEqual(statement('SELECT 1', 1))
    expect(lexer.next()).toEqual(statement('SELECT 2', 1))
    expect(lexer.next()).toBeNull()
    lexer.push('ECT 3;')
    expect((lexer as unknown as { text: string }).text).toBe('SELECT 3;')
    expect(lexer.next()).toEqual(statement('SELECT 3', 1))
  })

  it('tells the line the next text starts on', () => {
    const lexer = new SqlLexer()
    lexer.push('SELECT 1;\nSELECT\n')
    expect(lexer.next()).toEqual(statement('SELECT 1', 1))
    expect(lexer.next()).toBeNull()
    expect(lexer.nextLine()).toBe(3)
  })
})
