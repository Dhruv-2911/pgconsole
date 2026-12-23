// The results grid's filter box and column sort, shared by the page (results it holds whole) and
// the backend (results it keeps, SPEC-result-paging.md), so both give the same rows in the same
// order. Values are PostgreSQL's text or null; the page also holds undefined, a new row's DEFAULT.

// Whether a row has the filter text in any column, ignoring case. NULL never matches.
export function rowFilter(filter: string): (values: ArrayLike<unknown>) => boolean {
  const lowerFilter = filter.toLowerCase()
  return (values) => {
    for (let i = 0; i < values.length; i++) {
      const value = values[i]
      if (value !== null && String(value).toLowerCase().includes(lowerFilter)) return true
    }
    return false
  }
}

type SortKind = 'number' | 'boolean' | 'date' | 'text'

function sortKind(type: string): SortKind {
  const pgType = type.toLowerCase().replace(/\(.*\)/, '')
  if (/^(int[248]?|smallint|bigint|float[48]?|real|double precision|numeric|decimal|oid|serial|bigserial|smallserial)$/.test(pgType)) return 'number'
  if (pgType === 'bool' || pgType === 'boolean') return 'boolean'
  if (/^(date|timestamp|timestamptz|timestamp with(out)? time zone|time|timetz)$/.test(pgType)) return 'date'
  return 'text'
}

// `indexes` sorted by the value `valueAt` gives each, for a column of PostgreSQL type `type`:
// numbers, booleans (false first) and dates by value, everything else as text in the locale's
// order; NULLs last either way. As in PostgreSQL, NaN is the largest number and infinity and
// -infinity the last and first dates; a date that doesn't parse (a time of day) goes after the
// dates, in text order. Stable: equal values keep their order. Each value is read and
// converted once, not once per comparison.
export function sortIndexes(
  indexes: ArrayLike<number>,
  valueAt: (index: number) => unknown,
  type: string,
  direction: 'asc' | 'desc',
): Uint32Array {
  const kind = sortKind(type)
  const dir = direction === 'asc' ? 1 : -1
  // The values, with the index of each one's row; the rows with NULL go last, in their order.
  const values: unknown[] = []
  const rowOf: number[] = []
  const nulls: number[] = []
  for (let k = 0; k < indexes.length; k++) {
    const value = valueAt(indexes[k])
    if (value == null) {
      nulls.push(indexes[k])
    } else {
      values.push(value)
      rowOf.push(indexes[k])
    }
  }
  const keys = new Float64Array(kind === 'text' ? 0 : values.length)
  for (let p = 0; p < keys.length; p++) {
    const value = values[p]
    if (kind === 'number') {
      const n = Number(value)
      keys[p] = isNaN(n) ? Infinity : n
    } else if (kind === 'boolean') {
      keys[p] = value === 'true' || value === true ? 1 : 0
    } else {
      keys[p] = value === 'infinity' ? Infinity : value === '-infinity' ? -Infinity : new Date(String(value)).getTime()
    }
  }

  // Positions into `values`, sorted
  const order = Array.from({ length: values.length }, (_, p) => p)
  const byKey = (a: number, b: number) => keys[a] === keys[b] ? 0 : keys[a] < keys[b] ? -dir : dir
  if (kind === 'number' || kind === 'boolean') {
    order.sort(byKey)
  } else if (kind === 'date') {
    order.sort((a, b) => {
      const aDate = !isNaN(keys[a])
      const bDate = !isNaN(keys[b])
      if (aDate && bDate) return byKey(a, b)
      if (aDate !== bDate) return aDate ? -dir : dir
      return String(values[a]).localeCompare(String(values[b])) * dir
    })
  } else {
    order.sort((a, b) => String(values[a]).localeCompare(String(values[b])) * dir)
  }

  const sorted = new Uint32Array(indexes.length)
  for (let p = 0; p < order.length; p++) sorted[p] = rowOf[order[p]]
  sorted.set(nulls, order.length)
  return sorted
}
