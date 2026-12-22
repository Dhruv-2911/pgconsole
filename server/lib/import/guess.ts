import type { ImportRow } from './types'

// A new table's column types, guessed from the file's first rows (SPEC-data-import.md,
// "Guessing types"): the first type in TYPES that every value of the column fits.

export const GUESS_ROWS = 1000

const TYPES = ['boolean', 'bigint', 'numeric', 'date', 'timestamp', 'timestamptz', 'jsonb', 'text'] as const
export type GuessedType = (typeof TYPES)[number]

// No leading zeros, so a code such as 02134 stays text.
const BOOLEAN = /^(true|false|t|f)$/i
const INTEGER = /^[+-]?(0|[1-9]\d*)$/
const NUMBER = /^[+-]?((0|[1-9]\d*)(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/
const TIME = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?$/
const OFFSET = /(Z|[+-]([01]\d|2[0-3])(:?[0-5]\d){0,2})$/i

const BIGINT_MIN = BigInt('-9223372036854775808')
const BIGINT_MAX = BigInt('9223372036854775807')
const DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

const isLeap = (year: number) => year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)

function isDate(value: string): boolean {
  const match = DATE.exec(value)
  if (!match) return false
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])]
  return year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= (month === 2 && isLeap(year) ? 29 : DAYS[month - 1])
}

const isTimestamp = (value: string) =>
  (value[10] === ' ' || value[10] === 'T') && isDate(value.slice(0, 10)) && TIME.test(value.slice(11))

function isTimestamptz(value: string): boolean {
  const offset = OFFSET.exec(value)
  return offset !== null && isTimestamp(value.slice(0, offset.index))
}

function isJson(value: string): boolean {
  if (value[0] !== '{' && value[0] !== '[') return false
  try {
    JSON.parse(value)
    return true
  } catch {
    return false
  }
}

function fits(type: GuessedType, value: string): boolean {
  switch (type) {
    case 'boolean':
      return BOOLEAN.test(value)
    case 'bigint':
      return INTEGER.test(value) && BigInt(value) >= BIGINT_MIN && BigInt(value) <= BIGINT_MAX
    case 'numeric':
      return NUMBER.test(value)
    case 'date':
      return isDate(value)
    case 'timestamp':
      return isDate(value) || isTimestamp(value)
    case 'timestamptz':
      return isDate(value) || isTimestamp(value) || isTimestamptz(value)
    case 'jsonb':
      return isJson(value)
    case 'text':
      return true
  }
}

export function guessTypes(width: number, rows: readonly ImportRow[]): GuessedType[] {
  const sample = rows.slice(0, GUESS_ROWS)
  return Array.from({ length: width }, (_, column) => {
    const values = sample.map((row) => row.values[column]).filter((value): value is string => value !== null && value !== undefined)
    if (values.length === 0) return 'text'
    return TYPES.find((type) => values.every((value) => fits(type, value))) ?? 'text'
  })
}
