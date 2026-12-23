import { describe, it, expect } from 'vitest'
import { rowFilter, sortIndexes } from '../src/lib/result-rows'

// The grid's filter box and column sort (SPEC-result-paging.md decision 4): the page applies
// them to the rows it holds, the backend to the results it keeps.

const order = (values: (string | null | undefined)[], type: string, direction: 'asc' | 'desc' = 'asc') =>
  Array.from(sortIndexes(values.map((_, i) => i), (i) => values[i], type, direction), (i) => values[i])

describe('rowFilter', () => {
  it('matches the text in any column, ignoring case', () => {
    const matches = rowFilter('BoB')
    expect(matches(['1', 'Alice', 'x'])).toBe(false)
    expect(matches(['2', 'bobby', 'x'])).toBe(true)
    expect(matches(['3', 'x', 'ROBOBO'])).toBe(true)
  })

  it('never matches a NULL', () => {
    expect(rowFilter('null')([null, null])).toBe(false)
    expect(rowFilter('nul')(['null'])).toBe(true)
  })

  it('reads a new row\'s DEFAULT (undefined) as its text, as the grid always has', () => {
    expect(rowFilter('undef')([undefined])).toBe(true)
  })
})

describe('sortIndexes', () => {
  it('sorts numeric types by value, not as text', () => {
    expect(order(['10', '9', '-1.5', '100'], 'int4')).toEqual(['-1.5', '9', '10', '100'])
    expect(order(['10', '9', '100'], 'numeric', 'desc')).toEqual(['100', '10', '9'])
    expect(order(['2.5', '10'], 'float8')).toEqual(['2.5', '10'])
  })

  it('sorts booleans false before true', () => {
    expect(order(['true', 'false', 'true', 'false'], 'bool')).toEqual(['false', 'false', 'true', 'true'])
    expect(order(['false', 'true'], 'bool', 'desc')).toEqual(['true', 'false'])
  })

  it('sorts dates and timestamps by time, and as text when one isn\'t a date', () => {
    expect(order(['2024-03-01', '2023-12-31', '2024-01-15'], 'date')).toEqual(['2023-12-31', '2024-01-15', '2024-03-01'])
    expect(order(['2024-01-01 10:00:00+05:30', '2024-01-01 06:00:00+00'], 'timestamptz')).toEqual(['2024-01-01 10:00:00+05:30', '2024-01-01 06:00:00+00'])
    expect(order(['infinity', '2024-01-01'], 'date')).toEqual(['2024-01-01', 'infinity'])
  })

  it('sorts other types as text, in the locale\'s order', () => {
    expect(order(['b', 'B', 'a', 'A', '_x'], 'text')).toEqual(['_x', 'a', 'A', 'b', 'B'])
    expect(order(['item 10', 'item 9'], 'varchar')).toEqual(['item 10', 'item 9'])
    expect(order(['{"a":2}', '{"a":1}'], 'jsonb', 'desc')).toEqual(['{"a":2}', '{"a":1}'])
  })

  it('puts NULLs last in either direction', () => {
    expect(order([null, '2', undefined, '1'], 'int8')).toEqual(['1', '2', null, undefined])
    expect(order([null, '2', '1'], 'int8', 'desc')).toEqual(['2', '1', null])
    expect(order(['b', null, 'a'], 'text', 'desc')).toEqual(['b', 'a', null])
  })

  it('keeps rows with equal values in their order (a stable sort), in either direction', () => {
    const rows = [['1', 'a'], ['2', 'b'], ['1', 'c'], ['2', 'd'], ['1', 'e']]
    const by = (direction: 'asc' | 'desc') => Array.from(sortIndexes([0, 1, 2, 3, 4], (i) => rows[i][0], 'int4', direction), (i) => rows[i][1])
    expect(by('asc')).toEqual(['a', 'c', 'e', 'b', 'd'])
    expect(by('desc')).toEqual(['b', 'd', 'a', 'c', 'e'])
  })

  it('sorts a subset of the rows, given as their indexes', () => {
    const values = ['5', '1', '4', '2', '3']
    expect(Array.from(sortIndexes(new Uint32Array([0, 2, 4]), (i) => values[i], 'int4', 'asc'))).toEqual([4, 2, 0])
  })

  it('reads the type the way the grid does: case and a type modifier don\'t matter', () => {
    expect(order(['10', '9'], 'NUMERIC(10,2)')).toEqual(['9', '10'])
  })

  it('puts NaN after the other numbers, and infinity and -infinity at the ends of the dates, as PostgreSQL does', () => {
    expect(order(['NaN', '2', 'Infinity', '-Infinity', '1'], 'float8')).toEqual(['-Infinity', '1', '2', 'NaN', 'Infinity'])
    expect(order(['2', 'NaN', '1'], 'numeric', 'desc')).toEqual(['NaN', '2', '1'])
    expect(order(['infinity', '2024-01-01', '-infinity', '1999-12-31'], 'timestamptz')).toEqual(['-infinity', '1999-12-31', '2024-01-01', 'infinity'])
  })

  it('puts dates that don\'t parse after the others, in text order', () => {
    expect(order(['b', '2024-01-02', 'a', '2024-01-01'], 'date')).toEqual(['2024-01-01', '2024-01-02', 'a', 'b'])
    expect(order(['12:00:00', '09:30:00', '10:00:00'], 'time')).toEqual(['09:30:00', '10:00:00', '12:00:00'])
  })

  it('gives the order the grid\'s comparator gave, comparing value by value', () => {
    // The grid's sort before this module (booleans now read as text, as the page gets them).
    const gridSort = (values: (string | null)[], type: string, direction: 'asc' | 'desc') => {
      const dir = direction === 'asc' ? 1 : -1
      const pgType = type.toLowerCase().replace(/\(.*\)/, '')
      const isNumeric = /^(int[248]?|smallint|bigint|float[48]?|real|double precision|numeric|decimal|oid|serial|bigserial|smallserial)$/.test(pgType)
      const isBool = pgType === 'bool' || pgType === 'boolean'
      const isDate = /^(date|timestamp|timestamptz|timestamp with(out)? time zone|time|timetz)$/.test(pgType)
      return [...values].sort((av, bv) => {
        if (av == null && bv == null) return 0
        if (av == null) return 1
        if (bv == null) return -1
        if (isNumeric) return (Number(av) - Number(bv)) * dir
        if (isBool) return ((av === 'true' ? 1 : 0) - (bv === 'true' ? 1 : 0)) * dir
        if (isDate) {
          const ta = new Date(String(av)).getTime()
          const tb = new Date(String(bv)).getTime()
          if (!isNaN(ta) && !isNaN(tb)) return (ta - tb) * dir
        }
        return String(av).localeCompare(String(bv)) * dir
      })
    }
    let seed = 7
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647
    const pick = <T,>(items: T[]) => items[Math.floor(random() * items.length)]
    const samples: Record<string, () => string | null> = {
      int8: () => pick([null, String(Math.floor(random() * 50) - 25)]),
      numeric: () => pick([null, (random() * 100).toFixed(2), String(Math.floor(random() * 5))]),
      bool: () => pick([null, 'true', 'false']),
      timestamptz: () => pick([null, `2024-0${1 + Math.floor(random() * 9)}-1${Math.floor(random() * 9)} 10:00:00+00`]),
      time: () => pick([null, `1${Math.floor(random() * 9)}:00:00`, `0${Math.floor(random() * 9)}:30:00`]),
      text: () => pick([null, '', 'a', 'B', 'b', 'é', 'Z', 'a b', '10', '9', 'Ab']),
    }
    for (const [type, sample] of Object.entries(samples)) {
      const values = Array.from({ length: 300 }, sample)
      for (const direction of ['asc', 'desc'] as const) {
        expect(order(values, type, direction), `${type} ${direction}`).toEqual(gridSort(values, type, direction))
      }
    }
  })
})
