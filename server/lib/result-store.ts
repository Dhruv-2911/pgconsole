// Large query results the backend keeps so the grid can fetch the page it shows, as pgAdmin
// does (SPEC-result-paging.md). ExecuteSQL keeps a result of more than RESULT_PAGE_ROWS rows; a
// result belongs to the user who ran it, on its connection. Rows stay as arrays of PostgreSQL's
// text (null for NULL), as the query returned them. Results go when released, after an hour
// unused, or, least recently used first, when the kept results pass a gigabyte.
import { randomUUID } from 'node:crypto'
import { rowFilter, sortIndexes } from '../../src/lib/result-rows'

export type ResultValue = string | null

export const KEPT_RESULTS_MAX_BYTES = 1024 * 1024 * 1024
export const KEPT_RESULT_IDLE_MS = 60 * 60 * 1000

// What V8 spends on a row (an array: its header and a slot per value) and on each string besides
// its characters. 2,000,000 rows of 10 values (128 characters a row) took 440 bytes a row in
// Node 22; Electron, with pointer compression, needs about a quarter less.
const ROW_BYTES = 48
const SLOT_BYTES = 8
const STRING_BYTES = 20

export function estimateResultBytes(rows: ResultValue[][]): number {
  let bytes = 0
  for (const row of rows) {
    bytes += ROW_BYTES + SLOT_BYTES * row.length
    for (const value of row) if (value !== null) bytes += STRING_BYTES + value.length
  }
  return bytes
}

export interface KeptColumn {
  name: string
  type: string // PostgreSQL type name: the sort compares by it
}

export interface ResultRowsRequest {
  offset: number
  limit: number
  sortColumn?: string // a column's name; '' or absent for the result's own order
  sortDescending?: boolean
  filter?: string
}

export interface ResultRows {
  rows: ResultValue[][]
  indexes: number[] // each row's position in the result, from 0
  matchingRows: number // rows that pass the filter (all of them without one)
}

interface KeptResult {
  id: string
  owner: string
  connectionId: string
  columns: KeptColumn[]
  rows: ResultValue[][]
  bytes: number
  lastUsed: number
  // The rows in the order of the last sort and filter asked for (null: all, in their order)
  view?: { key: string; indexes: Uint32Array | null }
}

export function createResultStore({ maxBytes = KEPT_RESULTS_MAX_BYTES, idleMs = KEPT_RESULT_IDLE_MS, now = Date.now } = {}) {
  // Least recently used first: a result is moved to the end when it's used
  const results = new Map<string, KeptResult>()
  let keptBytes = 0

  function drop(result: KeptResult) {
    results.delete(result.id)
    keptBytes -= result.bytes
  }

  function sweep() {
    const time = now()
    for (const result of results.values()) if (time - result.lastUsed > idleMs) drop(result)
  }

  function find(id: string, owner: string, connectionId: string): KeptResult | undefined {
    sweep()
    const result = results.get(id)
    return result && result.owner === owner && result.connectionId === connectionId ? result : undefined
  }

  function view(result: KeptResult, request: ResultRowsRequest): Uint32Array | null {
    const filter = request.filter ?? ''
    const sortColumn = request.sortColumn ?? ''
    // The column the grid shows under that name: the last with it, as its rows are keyed by name
    const column = sortColumn ? result.columns.map((c) => c.name).lastIndexOf(sortColumn) : -1
    if (sortColumn && column === -1) throw new Error(`The result has no column "${sortColumn}"`)
    const key = JSON.stringify([column, column >= 0 && !!request.sortDescending, filter])
    if (result.view?.key === key) return result.view.indexes

    let indexes: Uint32Array | null = null
    if (filter) {
      const matches = rowFilter(filter)
      const matching: number[] = []
      for (let i = 0; i < result.rows.length; i++) if (matches(result.rows[i])) matching.push(i)
      indexes = Uint32Array.from(matching)
    }
    if (column >= 0) {
      const { rows } = result
      const all = indexes ?? Uint32Array.from({ length: rows.length }, (_, i) => i)
      indexes = sortIndexes(all, (i) => rows[i][column], result.columns[column].type, request.sortDescending ? 'desc' : 'asc')
    }
    result.view = { key, indexes }
    return indexes
  }

  return {
    // Keeps a result's rows and returns its id. The rows are kept as they are, not copied.
    keep({ owner, connectionId, columns, rows }: { owner: string; connectionId: string; columns: KeptColumn[]; rows: ResultValue[][] }): string {
      sweep()
      const result: KeptResult = { id: randomUUID(), owner, connectionId, columns, rows, bytes: estimateResultBytes(rows), lastUsed: now() }
      results.set(result.id, result)
      keptBytes += result.bytes
      for (const old of results.values()) {
        if (keptBytes <= maxBytes) break
        if (old !== result) drop(old)
      }
      return result.id
    },

    // A range of a result's rows, after its sort and filter; undefined when the result is gone
    // or isn't this user's on this connection. Throws for a column the result doesn't have.
    rows(id: string, owner: string, connectionId: string, request: ResultRowsRequest): ResultRows | undefined {
      const result = find(id, owner, connectionId)
      if (!result) return undefined
      result.lastUsed = now()
      results.delete(id)
      results.set(id, result)

      const indexes = view(result, request)
      const matchingRows = indexes ? indexes.length : result.rows.length
      const start = Math.max(0, request.offset)
      const end = Math.min(matchingRows, start + Math.max(0, request.limit))
      const page: ResultRows = { rows: [], indexes: [], matchingRows }
      for (let k = start; k < end; k++) {
        const index = indexes ? indexes[k] : k
        page.rows.push(result.rows[index])
        page.indexes.push(index)
      }
      return page
    },

    // Lets a result go; false when there's no such result of this user's on this connection.
    release(id: string, owner: string, connectionId: string): boolean {
      const result = find(id, owner, connectionId)
      if (result) drop(result)
      return !!result
    },

    sweep,
    keptBytes: () => keptBytes,
  }
}

export const resultStore = createResultStore()
// Results unused for an hour go even while no one fetches or keeps another.
setInterval(() => resultStore.sweep(), 60 * 1000).unref()
