import { describe, it, expect } from 'vitest'
import { guessTypes, GUESS_ROWS } from '../server/lib/import/guess'

// One column's guess from its values, one value per row.
const guess = (...values: (string | null)[]) => guessTypes(1, values.map((value, i) => ({ row: i + 1, values: [value] })))[0]

describe('guessTypes', () => {
  it.each([
    ['boolean', ['true', 'false', 't', 'F', 'TRUE']],
    ['bigint', ['1', '-42', '0', '+7', '9223372036854775807', '-9223372036854775808']],
    ['numeric', ['1', '2.5', '-0.25', '1e3', '.5', '0.10']],
    ['date', ['2026-12-22', '1900-02-28', '2024-02-29']],
    ['timestamp', ['2026-12-22 10:00', '2026-12-22T10:00:00', '2026-12-22 10:00:00.123456']],
    ['timestamptz', ['2026-12-22 10:00:00+00', '2026-12-22T10:00:00Z', '2026-12-22 10:00:00+05:30', '2026-12-22 10:00-0800']],
    ['jsonb', ['{"a": 1}', '[1, 2]', '[]']],
    ['text', ['hello', '1']],
  ])('guesses %s', (type, values) => {
    expect(guess(...values)).toBe(type)
  })

  it('guesses numeric for integers past bigint\'s range', () => {
    expect(guess('9223372036854775808')).toBe('numeric')
    expect(guess('-9223372036854775809')).toBe('numeric')
    expect(guess('123456789012345678901234567890')).toBe('numeric')
  })

  it('takes the first type every value fits: dates fit timestamp, both fit timestamptz', () => {
    expect(guess('2026-12-22', '2026-12-22 10:00:00')).toBe('timestamp')
    expect(guess('2026-12-22', '2026-12-22 10:00:00', '2026-12-22 10:00:00+00')).toBe('timestamptz')
    expect(guess('1', 'true')).toBe('text')
    expect(guess('2026-12-22', '1')).toBe('text')
  })

  it('reads dates and times as the Excel reader writes them', () => {
    expect(guess('1904-01-01', '1908-01-02 06:00:00')).toBe('timestamp')
    expect(guess('18:00:00')).toBe('text')
  })

  it('keeps numbers with a leading zero as text, so the zeros are not lost', () => {
    expect(guess('02134', '10001')).toBe('text')
    expect(guess('00.5')).toBe('text')
    expect(guess('0', '0.5', '-0')).toBe('numeric')
  })

  it('guesses text for values Postgres would not read as the type', () => {
    expect(guess('2026-02-30')).toBe('text')
    expect(guess('2026-12-22 25:00')).toBe('text')
    expect(guess('{a,b}')).toBe('text') // an array literal, not JSON
    expect(guess(' 12')).toBe('text')
  })

  it('skips NULLs, but empty text is text', () => {
    expect(guess(null, '1', null)).toBe('bigint')
    expect(guess('1', '')).toBe('text')
  })

  it('guesses text for a column with no values', () => {
    expect(guess(null, null)).toBe('text')
    expect(guessTypes(2, [])).toEqual(['text', 'text'])
  })

  it('guesses each column on its own', () => {
    const rows = [
      { row: 2, values: ['1', 'a', 't'] },
      { row: 3, values: ['2', 'b', null] },
    ]
    expect(guessTypes(3, rows)).toEqual(['bigint', 'text', 'boolean'])
  })

  it(`looks at the first ${GUESS_ROWS} rows only`, () => {
    const rows = Array.from({ length: GUESS_ROWS }, (_, i) => ({ row: i + 1, values: [String(i)] }))
    rows.push({ row: GUESS_ROWS + 1, values: ['x'] })
    expect(guessTypes(1, rows)).toEqual(['bigint'])
  })
})
