// Where each statement of a SQL file ends (SPEC-sql-files.md, decision 5), found character by
// character the way psql's own lexer does: it follows quoted text ('…', E'…', "…"), dollar
// quotes ($tag$…$tag$), -- and nested /* */ comments, parentheses and BEGIN ATOMIC bodies, and a
// ';' outside all of them ends the statement. It only finds boundaries; what a statement is and
// needs is @libpg-query/parser's job. This is the one place SQL is split outside the parser.
//
// Pull-based: push() decoded text, end() at the end of the input, and next() gives the next
// item, or null when it needs more text. It keeps only text it hasn't returned. Besides
// statements it gives psql's backslash lines and, after startCopyData(), the lines of
// COPY … FROM stdin data up to \.

export type SqlFileItem =
  | { kind: 'statement'; text: string; line: number } // without the ';' that ends it
  | { kind: 'psql'; command: string; args: string; line: number }
  | { kind: 'copyLine'; text: string; line: number } // without its line end
  | { kind: 'copyEnd'; line: number }

// A problem with the file itself, at a line.
export class SqlFileError extends Error {
  constructor(readonly line: number, message: string) {
    super(`Line ${line.toLocaleString('en-US')}: ${message}`)
    this.name = 'SqlFileError'
  }
}

export const MAX_ITEM_LENGTH = 64 * 1024 * 1024

const NL = 10
const CR = 13
const QUOTE = 39
const DQUOTE = 34
const DOLLAR = 36
const DASH = 45
const SLASH = 47
const STAR = 42
const LPAREN = 40
const RPAREN = 41
const SEMICOLON = 59
const BACKSLASH = 92
const DOT = 46

// Blanks as Postgres has them: space, \t, \n, \v, \f, \r.
const isBlank = (c: number) => c === 32 || (c >= 9 && c <= 13)
// An identifier's first character (any non-ASCII one too), and the ones after it.
const isLetter = (c: number) => (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 95 || c >= 128
const isDigit = (c: number) => c >= 48 && c <= 57
const isIdentChar = (c: number) => isLetter(c) || isDigit(c) || c === DOLLAR
const isTagChar = (c: number) => isLetter(c) || isDigit(c)

type Inside = 'code' | 'string' | 'escapeString' | 'name' | 'dollar' | 'lineComment' | 'comment'

const UNCLOSED: Partial<Record<Inside, string>> = {
  string: 'a quoted string',
  escapeString: 'a quoted string',
  name: 'a quoted name',
  dollar: 'a dollar-quoted string',
  comment: 'a comment',
}

const ROUTINE_WORDS = new Set(['create', 'or', 'replace', 'function', 'procedure'])

const NOT_A_TAG = -1
const WAIT = -2

const sizeText = (n: number) => (n >= 1024 * 1024 ? `${Math.floor(n / (1024 * 1024))} MB` : `${n.toLocaleString('en-US')} characters`)

export class SqlLexer {
  private text = ''
  private at = 0 // the next character to look at
  private line = 1 // the line of text[at]
  private ended = false
  private copy: 'off' | 'start' | 'data' = 'off'
  private copyLine = 0 // the COPY statement's line
  private lastLine = 0 // the line of the last statement returned

  // The statement being read
  private start = -1 // its first character; -1 before it
  private startLine = 0
  private inside: Inside = 'code'
  private insideLine = 0 // where the quote or comment began
  private tag = '' // the dollar quote's delimiter
  private depth = 0 // of nested comments
  private parens = 0
  private begins = 0 // BEGIN … END (and CASE … END in one) in a function's body
  private words = 0 // identifiers read
  private head: string[] = [] // the first four's initials, when they are CREATE, OR, REPLACE, FUNCTION or PROCEDURE
  private word = -1 // the start of the identifier being read

  constructor(private readonly maxLength = MAX_ITEM_LENGTH) {}

  push(text: string): void {
    const keep = this.start >= 0 ? this.start : this.at
    this.text = this.text.slice(keep) + text
    this.at -= keep
    if (this.start >= 0) this.start -= keep
    if (this.word >= 0) this.word -= keep
  }

  end(): void {
    this.ended = true
  }

  // The line that the next text pushed starts on.
  nextLine(): number {
    let line = this.line
    for (let i = this.at; i < this.text.length; i++) if (this.text.charCodeAt(i) === NL) line++
    return line
  }

  // The statement just returned is a COPY … FROM stdin: its data starts on the next line.
  startCopyData(): void {
    this.copy = 'start'
    this.copyLine = this.lastLine
  }

  next(): SqlFileItem | null {
    return this.copy === 'off' ? this.nextSql() : this.nextCopyLine()
  }

  private nextSql(): SqlFileItem | null {
    const text = this.text
    const n = text.length
    while (this.at < n) {
      const c = text.charCodeAt(this.at)
      switch (this.inside) {
        case 'code': {
          if (isIdentChar(c)) {
            if (this.word < 0) {
              if (c === DOLLAR) {
                const end = this.dollarTag()
                if (end === WAIT) return this.wait()
                if (end !== NOT_A_TAG) {
                  this.begin()
                  this.enter('dollar')
                  this.tag = text.slice(this.at, end)
                  this.at = end
                  continue
                }
              }
              this.begin()
              this.word = this.at
            }
            this.at++
            continue
          }
          // E'…' only when the E is a word of its own
          const escapes = this.word >= 0 && this.at - this.word === 1 && (text.charCodeAt(this.word) | 0x20) === 101
          if (this.word >= 0) this.endWord()
          if (isBlank(c)) {
            if (c === NL) this.line++
            this.at++
            continue
          }
          if (c === DASH || c === SLASH) {
            if (this.at + 1 >= n && !this.ended) return this.wait()
            const d = text.charCodeAt(this.at + 1)
            if (c === DASH && d === DASH) {
              this.enter('lineComment')
              this.at += 2
              continue
            }
            if (c === SLASH && d === STAR) {
              this.enter('comment')
              this.depth = 1
              this.at += 2
              continue
            }
          }
          if (c === BACKSLASH && this.start < 0) return this.psqlLine()
          if (c === SEMICOLON && this.parens === 0 && this.begins === 0) {
            const item = this.statement(this.at)
            this.at++
            if (item) return item
            continue
          }
          this.begin()
          if (c === QUOTE) this.enter(escapes ? 'escapeString' : 'string')
          else if (c === DQUOTE) this.enter('name')
          else if (c === LPAREN) this.parens++
          else if (c === RPAREN && this.parens > 0) this.parens--
          this.at++
          continue
        }
        case 'string':
        case 'escapeString':
        case 'name': {
          const quote = this.inside === 'name' ? DQUOTE : QUOTE
          if (c === BACKSLASH && this.inside === 'escapeString') {
            if (this.at + 1 >= n && !this.ended) return this.wait()
            if (text.charCodeAt(this.at + 1) === NL) this.line++
            this.at += 2
            continue
          }
          if (c === quote) {
            if (this.at + 1 >= n && !this.ended) return this.wait()
            if (text.charCodeAt(this.at + 1) === quote) this.at += 2
            else {
              this.inside = 'code'
              this.at++
            }
            continue
          }
          break
        }
        case 'dollar':
          if (c === DOLLAR) {
            if (n - this.at < this.tag.length && !this.ended) return this.wait()
            if (text.startsWith(this.tag, this.at)) {
              this.inside = 'code'
              this.at += this.tag.length
              continue
            }
          }
          break
        case 'lineComment':
          if (c === NL) this.inside = 'code'
          break
        case 'comment':
          if (c === SLASH || c === STAR) {
            if (this.at + 1 >= n && !this.ended) return this.wait()
            const d = text.charCodeAt(this.at + 1)
            if (c === SLASH && d === STAR) {
              this.depth++
              this.at += 2
              continue
            }
            if (c === STAR && d === SLASH) {
              if (--this.depth === 0) this.inside = 'code'
              this.at += 2
              continue
            }
          }
          break
      }
      if (c === NL) this.line++
      this.at++
    }
    if (!this.ended) return this.wait()
    const what = UNCLOSED[this.inside]
    if (what) throw new SqlFileError(this.insideLine, `${what} starts here and isn't closed before the end of the file`)
    return this.statement(n)
  }

  // After a $ that doesn't follow an identifier: the end of a dollar quote's opening delimiter
  // ($$ or $tag$, the tag not starting with a digit), NOT_A_TAG ($1, a lone $), or WAIT.
  private dollarTag(): number {
    const text = this.text
    let i = this.at + 1
    if (i < text.length && isDigit(text.charCodeAt(i))) return NOT_A_TAG
    while (i < text.length && isTagChar(text.charCodeAt(i))) i++
    if (i >= text.length) return this.ended ? NOT_A_TAG : WAIT
    return text.charCodeAt(i) === DOLLAR ? i + 1 : NOT_A_TAG
  }

  private begin(): void {
    if (this.start < 0) {
      this.start = this.at
      this.startLine = this.line
    }
  }

  private enter(inside: Inside): void {
    this.inside = inside
    this.insideLine = this.line
  }

  // An identifier ended. In CREATE [OR REPLACE] FUNCTION|PROCEDURE, as in psql, BEGIN … END
  // nests outside parentheses (and CASE … END within it), so a BEGIN ATOMIC body's ';' don't
  // end the statement.
  private endWord(): void {
    const from = this.word
    this.word = -1
    if (!isLetter(this.text.charCodeAt(from))) return // a number, or a $ that isn't a quote
    const word = this.at - from <= 9 ? this.text.slice(from, this.at).toLowerCase() : ''
    if (this.words < 4 && ROUTINE_WORDS.has(word)) this.head[this.words] = word[0]
    this.words++
    const [create, second, third, fourth] = this.head
    const routine = create === 'c' && (second === 'f' || second === 'p' || (second === 'o' && third === 'r' && (fourth === 'f' || fourth === 'p')))
    if (!routine || this.parens > 0) return
    if (word === 'begin') this.begins++
    else if (word === 'case' && this.begins > 0) this.begins++
    else if (word === 'end' && this.begins > 0) this.begins--
  }

  // The statement read so far, up to end, if it has any text; then the next one starts.
  private statement(end: number): SqlFileItem | null {
    const start = this.start
    const line = this.startLine
    this.start = -1
    this.inside = 'code'
    this.parens = 0
    this.begins = 0
    this.words = 0
    this.head = []
    this.word = -1
    if (start < 0) return null
    if (end - start > this.maxLength) throw this.tooLong(line, 'statement')
    let last = end
    while (isBlank(this.text.charCodeAt(last - 1))) last--
    this.lastLine = line
    return { kind: 'statement', text: this.text.slice(start, last), line }
  }

  // A line beginning with \ where a statement would start: a psql command, to its line's end.
  private psqlLine(): SqlFileItem | null {
    const text = this.text
    let eol = text.indexOf('\n', this.at)
    if (eol < 0) {
      if (!this.ended) return this.wait()
      eol = text.length
    }
    if (eol - this.at > this.maxLength) throw this.tooLong(this.line, 'line')
    const end = eol > this.at && text.charCodeAt(eol - 1) === CR ? eol - 1 : eol
    let name = this.at + 1
    while (name < end && !isBlank(text.charCodeAt(name))) name++
    const item: SqlFileItem = { kind: 'psql', command: text.slice(this.at + 1, name), args: text.slice(name, end).trim(), line: this.line }
    this.at = eol + 1
    this.line++
    return item
  }

  private nextCopyLine(): SqlFileItem | null {
    const text = this.text
    let eol = text.indexOf('\n', this.at)
    if (eol < 0) {
      if (!this.ended) return this.wait()
      if (this.copy === 'start' || this.at >= text.length) {
        throw new SqlFileError(this.copyLine, "the file ends before this COPY's data does (a line \\.)")
      }
      eol = text.length
    }
    const from = this.at
    const line = this.line
    const end = eol > from && text.charCodeAt(eol - 1) === CR ? eol - 1 : eol
    this.at = eol + 1
    this.line++
    if (this.copy === 'start') {
      for (let i = from; i < end; i++) {
        if (!isBlank(text.charCodeAt(i))) throw new SqlFileError(line, 'COPY … FROM stdin must end its line; its data starts on the next one')
      }
      this.copy = 'data'
      return this.nextCopyLine()
    }
    if (eol - from > this.maxLength) throw this.tooLong(line, 'line')
    if (end - from === 2 && text.charCodeAt(from) === BACKSLASH && text.charCodeAt(from + 1) === DOT) {
      this.copy = 'off'
      return { kind: 'copyEnd', line }
    }
    return { kind: 'copyLine', text: text.slice(from, end), line }
  }

  // More text is needed; what is kept for it must stay within the limit.
  private wait(): null {
    const from = this.start >= 0 ? this.start : this.at
    if (this.text.length - from > this.maxLength) {
      throw this.start >= 0 ? this.tooLong(this.startLine, 'statement') : this.tooLong(this.line, 'line')
    }
    return null
  }

  private tooLong(line: number, what: 'statement' | 'line'): SqlFileError {
    return new SqlFileError(line, `this ${what} is longer than ${sizeText(this.maxLength)}`)
  }
}
