// What the export writers (formats.ts, xlsx.ts) take. Shared by the page and the server,
// so nothing here may import Node or DOM APIs.

// How a column's values are written where a format has types. Values are Postgres's own
// text (or, from the results grid, whatever the grid holds); `text` is the catch-all.
export type ColumnCategory = 'integer' | 'float' | 'numeric' | 'boolean' | 'json' | 'text'

export interface ExportColumn {
  name: string
  category: ColumnCategory
}

// begin(), row() and end() each return the bytes to append to the file, so a writer
// never holds more than one row.
export interface ExportWriter {
  begin(): Uint8Array
  row(values: readonly unknown[]): Uint8Array
  end(): Uint8Array
  // Excel only: how many values were cut to its cell limit.
  readonly cellsCut?: number
}

const OID_CATEGORIES = new Map<number, ColumnCategory>([
  [20, 'integer'], [21, 'integer'], [23, 'integer'], [26, 'integer'],
  [700, 'float'], [701, 'float'],
  [1700, 'numeric'],
  [16, 'boolean'],
  [114, 'json'], [3802, 'json'],
])

// A result column's type OID (built-in types only); anything else is text.
export function categoryForOid(oid: number): ColumnCategory {
  return OID_CATEGORIES.get(oid) ?? 'text'
}

const TYPE_NAME_CATEGORIES = new Map<string, ColumnCategory>([
  ['int2', 'integer'], ['int4', 'integer'], ['int8', 'integer'], ['oid', 'integer'],
  ['float4', 'float'], ['float8', 'float'],
  ['numeric', 'numeric'],
  ['bool', 'boolean'],
  ['json', 'json'], ['jsonb', 'json'],
])

// The results grid's column types are pg_type names (arrays start with `_`: text).
export function categoryForTypeName(name: string): ColumnCategory {
  return TYPE_NAME_CATEGORIES.get(name) ?? 'text'
}
