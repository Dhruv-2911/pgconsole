import postgres from 'postgres'
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { Code, ConnectError, type HandlerContext } from '@connectrpc/connect'
import type { PartialMessage } from '@bufbuild/protobuf'
import type { ExecuteSQLRequest, ExecuteSQLResponse, FetchResultRowsRequest, FetchResultRowsResponse, ReleaseResultRequest } from '../src/gen/query_pb'
// server/connect.ts registers the services as it loads, and query-service imports it: load it first.
import '../server/connect'
import { queryServiceHandlers } from '../server/services/query-service'
import { loadConfigFromString } from '../server/lib/config'
import { clearAuditEventsForTest, listAuditEvents } from '../server/lib/audit'
import { startDemoDatabase, stopDemoDatabase } from '../server/lib/demo'
import { sortIndexes } from '../src/lib/result-rows'

// ExecuteSQL keeps a result of more than 10,000 rows in the backend and sends its first 10,000;
// FetchResultRows returns the others, and ReleaseResult lets it go (SPEC-result-paging.md).

let port: number

beforeAll(async () => {
  port = await startDemoDatabase()
  const sql = postgres({ host: '127.0.0.1', port, database: 'postgres', username: 'postgres', ssl: false, max: 1, onnotice: () => {} })
  try {
    await sql.unsafe(`
      CREATE TABLE public.page_rows (id int4 PRIMARY KEY, label text, flag bool);
      INSERT INTO public.page_rows
        SELECT g, CASE WHEN g % 7 = 0 THEN NULL ELSE 'row ' || g END, g % 3 = 0 FROM generate_series(1, 10001) g;
    `)
  } finally {
    await sql.end()
  }
}, 120_000)

afterAll(async () => {
  await stopDemoDatabase()
})

const connectionToml = (extra = '') => `
[[connections]]
id = "pg"
name = "PGlite"
host = "127.0.0.1"
port = ${port}
database = "postgres"
username = "postgres"
ssl_mode = "disable"
lazy = true
${extra}`

beforeEach(async () => {
  await loadConfigFromString(connectionToml())
  clearAuditEventsForTest()
})

const GUEST = { email: 'guest', name: 'Guest' }

function context(user: { email: string; name: string } = GUEST): HandlerContext {
  return { values: new Map([['user', user]]), signal: new AbortController().signal } as unknown as HandlerContext
}

async function execute(sql: string) {
  const req = { connectionId: 'pg', sql, queryId: 'q1', searchPath: '' } as ExecuteSQLRequest
  const messages: PartialMessage<ExecuteSQLResponse>[] = []
  for await (const message of queryServiceHandlers.executeSQL!(req, context()) as AsyncIterable<PartialMessage<ExecuteSQLResponse>>) {
    messages.push(message)
  }
  return messages
}

async function fetchRows(request: Partial<FetchResultRowsRequest>, user = GUEST) {
  const req = { connectionId: 'pg', offset: 0, limit: 10000, sortColumn: '', sortDescending: false, filter: '', ...request } as FetchResultRowsRequest
  const messages: PartialMessage<FetchResultRowsResponse>[] = []
  for await (const message of queryServiceHandlers.fetchResultRows!(req, context(user)) as AsyncIterable<PartialMessage<FetchResultRowsResponse>>) {
    messages.push(message)
  }
  return {
    messages,
    rows: messages.flatMap((m) => (m.rows ?? []).map((r) => r.values ?? [])),
    indexes: messages.flatMap((m) => m.rowIndexes ?? []),
    matchingRows: messages[messages.length - 1].matchingRows,
  }
}

async function failure(promise: Promise<unknown>): Promise<ConnectError> {
  try {
    await promise
  } catch (err) {
    return ConnectError.from(err)
  }
  throw new Error('expected a failure')
}

const release = (resultId: string, user = GUEST) =>
  queryServiceHandlers.releaseResult!({ connectionId: 'pg', resultId } as ReleaseResultRequest, context(user))

const rowsOf = (messages: PartialMessage<ExecuteSQLResponse>[]) => messages.flatMap((m) => (m.rows ?? []).map((r) => r.values ?? []))
const resultIdOf = (messages: PartialMessage<ExecuteSQLResponse>[]) => messages[messages.length - 1].resultId ?? ''

// The table as the grid gets it: '' for NULL, booleans as true and false
const expectedRow = (id: number) => [String(id), id % 7 === 0 ? '' : `row ${id}`, id % 3 === 0 ? 'true' : 'false']

describe('ExecuteSQL with large results', () => {
  it('sends a result of 10,000 rows whole, as before, and keeps nothing', async () => {
    const messages = await execute('SELECT * FROM public.page_rows WHERE id <= 10000 ORDER BY id')
    expect(messages.slice(1).map((m) => (m.rows ?? []).length)).toEqual([1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 0])
    expect(rowsOf(messages)).toHaveLength(10000)
    expect(rowsOf(messages)[9999]).toEqual(expectedRow(10000))
    expect(messages[messages.length - 1]).toMatchObject({ rowCount: 10000, error: '' })
    expect(resultIdOf(messages)).toBe('')
  })

  it('keeps a result of 10,001 rows and sends its first 10,000, the total and its id', async () => {
    const messages = await execute('SELECT * FROM public.page_rows ORDER BY id')
    const rows = rowsOf(messages)
    expect(rows).toHaveLength(10000)
    expect(rows[0]).toEqual(expectedRow(1))
    expect(rows[9999]).toEqual(expectedRow(10000))
    expect(messages[messages.length - 1]).toMatchObject({ rowCount: 10001, error: '' })
    const resultId = resultIdOf(messages)
    expect(resultId).not.toBe('')

    const page2 = await fetchRows({ resultId, offset: 10000 })
    expect(page2.rows).toEqual([expectedRow(10001)])
    expect(page2.indexes).toEqual([10000])
    expect(page2.matchingRows).toBe(10001)

    const first = await fetchRows({ resultId, offset: 0, limit: 2500 })
    expect(first.rows).toEqual(Array.from({ length: 2500 }, (_, i) => expectedRow(i + 1)))
    expect(first.messages.length).toBeGreaterThan(2) // in batches of at most 1,000 rows
    for (const message of first.messages) expect((message.rows ?? []).length).toBeLessThanOrEqual(1000)
  })

  it('sorts and filters the whole result with the grid\'s rules', async () => {
    const resultId = resultIdOf(await execute('SELECT * FROM public.page_rows ORDER BY id'))
    const all = Array.from({ length: 10001 }, (_, i) => i + 1)
    const labels = all.map((id) => (id % 7 === 0 ? null : `row ${id}`))
    const expectedOrder = Array.from(sortIndexes(all.map((_, i) => i), (i) => labels[i], 'text', 'desc'))

    const sorted = await fetchRows({ resultId, sortColumn: 'label', sortDescending: true, offset: 0, limit: 5 })
    expect(sorted.indexes).toEqual(expectedOrder.slice(0, 5))
    expect(sorted.rows).toEqual(expectedOrder.slice(0, 5).map((i) => expectedRow(i + 1)))
    const last = await fetchRows({ resultId, sortColumn: 'label', sortDescending: true, offset: 10000, limit: 5 })
    expect(last.rows[0][1]).toBe('') // NULLs last

    const filtered = await fetchRows({ resultId, filter: 'ROW 1000' })
    expect(filtered.rows.map((r) => r[0])).toEqual(['1000', '10000', '10001'])
    expect(filtered.matchingRows).toBe(3)

    const both = await fetchRows({ resultId, filter: 'row 1000', sortColumn: 'id', sortDescending: true, offset: 1, limit: 1 })
    expect(both).toMatchObject({ rows: [['10000', 'row 10000', 'false']], indexes: [9999], matchingRows: 3 })
  })

  it('refuses a sort column the result doesn\'t have', async () => {
    const resultId = resultIdOf(await execute('SELECT * FROM public.page_rows'))
    const err = await failure(fetchRows({ resultId, sortColumn: 'nope' }))
    expect(err.code).toBe(Code.InvalidArgument)
  })

  it('audits the query once; fetching its rows is not a new execution', async () => {
    const resultId = resultIdOf(await execute('SELECT * FROM public.page_rows'))
    await fetchRows({ resultId, offset: 10000 })
    await fetchRows({ resultId, sortColumn: 'id' })
    const events = listAuditEvents('pg', 100)
    expect(events.map((e) => e.action)).toEqual(['sql.execute'])
    expect(events[0]).toMatchObject({ row_count: 10001 })
  })

  it('lets a result go when it is released, and then says so', async () => {
    const resultId = resultIdOf(await execute('SELECT * FROM public.page_rows'))
    await release(resultId)
    const err = await failure(fetchRows({ resultId, offset: 10000 }))
    expect(err.code).toBe(Code.NotFound)
    expect(err.rawMessage).toBe('This result is no longer kept. Run the query again.')
  })
})

describe('Kept results: who can fetch them', () => {
  const alice = { email: 'alice@example.com', name: 'Alice' }
  const bob = { email: 'bob@example.com', name: 'Bob' }
  const usersToml = (alicePermissions: string) => connectionToml(`
[auth]
jwt_secret = "test-secret-key-at-least-32-characters-long"

[[users]]
email = "alice@example.com"
password = "pw"

[[users]]
email = "bob@example.com"
password = "pw"

[[iam]]
connection = "pg"
permissions = ${alicePermissions}
members = ["user:alice@example.com"]

[[iam]]
connection = "pg"
permissions = ["read"]
members = ["user:bob@example.com"]
`)

  async function keptByAlice() {
    const req = { connectionId: 'pg', sql: 'SELECT * FROM public.page_rows', queryId: '', searchPath: '' } as ExecuteSQLRequest
    const messages: PartialMessage<ExecuteSQLResponse>[] = []
    for await (const message of queryServiceHandlers.executeSQL!(req, context(alice)) as AsyncIterable<PartialMessage<ExecuteSQLResponse>>) messages.push(message)
    return resultIdOf(messages)
  }

  it('only lets the user who ran the query fetch or release its result', async () => {
    await loadConfigFromString(usersToml('["read"]'))
    const resultId = await keptByAlice()
    expect(resultId).not.toBe('')

    const err = await failure(fetchRows({ resultId, offset: 10000 }, bob))
    expect(err.code).toBe(Code.NotFound)
    await release(resultId, bob)
    expect((await fetchRows({ resultId, offset: 10000 }, alice)).rows).toHaveLength(1)
  })

  it('checks read on the connection on each fetch', async () => {
    await loadConfigFromString(usersToml('["read"]'))
    const resultId = await keptByAlice()
    await loadConfigFromString(usersToml('["write"]'))
    const err = await failure(fetchRows({ resultId, offset: 10000 }, alice))
    expect(err.code).toBe(Code.PermissionDenied)
    expect(err.rawMessage).toContain("'read'")
  })
})
