import { describe, it, expect } from 'vitest'
import { defaultFileName, exceedsExcelLimit, excelLimitWarning, formatsFor } from '../src/lib/export/files'

const table = { kind: 'table' as const, schema: 'public', table: 'orders' }
const query = { kind: 'query' as const, sql: 'SELECT 1', searchPath: '' }
const day = new Date(2026, 11, 22, 23, 30)  // local time

describe('defaultFileName', () => {
  it('names a table export <schema>_<table>_<date>.<ext>', () => {
    expect(defaultFileName(table, 'csv', day)).toBe('public_orders_2026-12-22.csv')
    expect(defaultFileName(table, 'markdown', day)).toBe('public_orders_2026-12-22.md')
    expect(defaultFileName(table, 'xlsx', day)).toBe('public_orders_2026-12-22.xlsx')
    expect(defaultFileName(table, 'sql', day)).toBe('public_orders_2026-12-22.sql')
  })

  it('names a query export query_<date>.<ext>', () => {
    expect(defaultFileName(query, 'json', day)).toBe('query_2026-12-22.json')
  })

  it("replaces characters a file name can't hold", () => {
    expect(defaultFileName({ kind: 'table', schema: 'my/app', table: 'a:b*c?"<>|\\d' }, 'tsv', day)).toBe('my_app_a_b_c______d_2026-12-22.tsv')
  })
})

describe('formatsFor', () => {
  it('offers all six formats for a table', () => {
    expect(formatsFor(table).map((f) => f.value)).toEqual(['csv', 'tsv', 'json', 'markdown', 'xlsx', 'sql'])
  })

  it('offers no SQL INSERT statements for a query', () => {
    expect(formatsFor(query).map((f) => f.value)).toEqual(['csv', 'tsv', 'json', 'markdown', 'xlsx'])
  })
})

describe('the Excel row limit', () => {
  it('is exceeded only above 1,048,575 rows', () => {
    expect(exceedsExcelLimit(1_048_575n)).toBe(false)
    expect(exceedsExcelLimit(1_048_576n)).toBe(true)
    expect(exceedsExcelLimit(-1n)).toBe(false)  // never analyzed: no estimate
    expect(exceedsExcelLimit(undefined)).toBe(false)
  })

  it('warns with the estimate', () => {
    expect(excelLimitWarning(2_000_000n)).toBe('This table has about 2,000,000 rows; Excel holds at most 1,048,575. Choose CSV to export all of them.')
  })
})
