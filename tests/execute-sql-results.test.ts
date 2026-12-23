import postgres from 'postgres'
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import type { HandlerContext } from '@connectrpc/connect'
import type { PartialMessage } from '@bufbuild/protobuf'
import type { ExecuteSQLRequest, ExecuteSQLResponse } from '../src/gen/query_pb'
// server/connect.ts registers the services as it loads, and query-service imports it: load it first.
import '../server/connect'
import { queryServiceHandlers } from '../server/services/query-service'
import { loadConfigFromString } from '../server/lib/config'
import { clearAuditEventsForTest, listAuditEvents } from '../server/lib/audit'
import { startDemoDatabase, stopDemoDatabase } from '../server/lib/demo'

// ExecuteSQL against PGlite: how a result's rows reach the client, and in what form.

let port: number

beforeAll(async () => {
  port = await startDemoDatabase()
  const sql = postgres({ host: '127.0.0.1', port, database: 'postgres', username: 'postgres', ssl: false, max: 1, onnotice: () => {} })
  try {
    await sql.unsafe(`
      CREATE TABLE public.res_many (id int4 PRIMARY KEY, label text NOT NULL, note text DEFAULT 'n');
      INSERT INTO public.res_many SELECT g, 'row ' || g, CASE WHEN g % 3 = 0 THEN NULL ELSE 'x' END FROM generate_series(1, 2500) g;
      CREATE TABLE public.res_wide (id int4, payload text);
      INSERT INTO public.res_wide SELECT g, repeat('y', 300000) FROM generate_series(1, 10) g;
    `)
  } finally {
    await sql.end()
  }
}, 120_000)

afterAll(async () => {
  await stopDemoDatabase()
})

beforeEach(async () => {
  await loadConfigFromString(`
[[connections]]
id = "pg"
name = "PGlite"
host = "127.0.0.1"
port = ${port}
database = "postgres"
username = "postgres"
ssl_mode = "disable"
lazy = true
`)
  clearAuditEventsForTest()
})

function context(): HandlerContext {
  return { values: new Map([['user', { email: 'guest', name: 'Guest' }]]), signal: new AbortController().signal } as unknown as HandlerContext
}

async function execute(sql: string): Promise<PartialMessage<ExecuteSQLResponse>[]> {
  const req = { connectionId: 'pg', sql, queryId: 'q1', searchPath: '' } as ExecuteSQLRequest
  const messages: PartialMessage<ExecuteSQLResponse>[] = []
  for await (const message of queryServiceHandlers.executeSQL!(req, context()) as AsyncIterable<PartialMessage<ExecuteSQLResponse>>) {
    messages.push(message)
  }
  return messages
}

const rowsOf = (messages: PartialMessage<ExecuteSQLResponse>[]) => messages.flatMap((m) => (m.rows ?? []).map((r) => r.values ?? []))

describe('ExecuteSQL results', () => {
  it('sends a large result in batches, in order, with the columns in the first batch', async () => {
    const messages = await execute('SELECT id, label, note FROM public.res_many ORDER BY id')
    // The first message carries only the backend PID (0 on PGlite), as before.
    expect(messages[0].columns ?? []).toHaveLength(0)
    expect(messages[0].rows ?? []).toHaveLength(0)

    const batches = messages.slice(1)
    expect(batches.length).toBeGreaterThan(2)
    for (const batch of batches) expect((batch.rows ?? []).length).toBeLessThanOrEqual(1000)
    expect(batches[0].columns?.map((c) => [c.name, c.type, c.isPrimaryKey, c.isNullable, c.hasDefault, c.tableName, c.schemaName])).toEqual([
      ['id', 'int4', true, false, false, 'res_many', 'public'],
      ['label', 'text', false, false, false, 'res_many', 'public'],
      ['note', 'text', false, true, true, 'res_many', 'public'],
    ])
    for (const batch of batches.slice(1)) expect(batch.columns ?? []).toHaveLength(0)

    const rows = rowsOf(messages)
    expect(rows).toHaveLength(2500)
    expect(rows[0]).toEqual(['1', 'row 1', 'x'])
    expect(rows[2]).toEqual(['3', 'row 3', ''])
    expect(rows[2499]).toEqual(['2500', 'row 2500', 'x'])

    const last = messages[messages.length - 1]
    expect(last.rowCount).toBe(2500)
    expect(last.error ?? '').toBe('')
  })

  it('keeps a batch of large values under about a megabyte', async () => {
    const messages = await execute('SELECT id, payload FROM public.res_wide ORDER BY id')
    const batches = messages.slice(1)
    for (const batch of batches) {
      const bytes = (batch.rows ?? []).reduce((sum, r) => sum + (r.values ?? []).reduce((s, v) => s + v.length, 0), 0)
      expect(bytes).toBeLessThanOrEqual(1024 * 1024 + 300000)
    }
    expect(rowsOf(messages).map((r) => r[0])).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'])
  })

  it("returns values as PostgreSQL's own text, with booleans as true and false", async () => {
    const messages = await execute(`SELECT
      '2024-01-01 10:00'::timestamp AS ts,
      '2024-01-01'::date AS d,
      'infinity'::timestamptz AS inf,
      '\\x00ff'::bytea AS b,
      '{"n": 12345678901234567890}'::jsonb AS j,
      true AS yes, false AS no,
      1.5::float8 AS f, 42::int4 AS i, 9007199254740993::int8 AS big,
      ARRAY[1, 2] AS arr,
      NULL::text AS nothing`)
    expect(rowsOf(messages)).toEqual([[
      '2024-01-01 10:00:00',
      '2024-01-01',
      'infinity',
      '\\x00ff',
      '{"n": 12345678901234567890}',
      'true', 'false',
      '1.5', '42', '9007199254740993',
      '{1,2}',
      '',
    ]])
    const columns = messages.find((m) => m.columns?.length)!.columns!
    expect(columns.map((c) => c.type)).toEqual(['timestamp', 'date', 'timestamptz', 'bytea', 'jsonb', 'bool', 'bool', 'float8', 'int4', 'int8', '_int4', 'text'])
  })

  it('audits the statement once, with its row count', async () => {
    await execute('SELECT id FROM public.res_many WHERE id <= 1500')
    const events = listAuditEvents('pg', 100).filter((e) => e.action === 'sql.execute')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ success: true, row_count: 1500 })
  })

  it('reports a statement without rows by its row count', async () => {
    const messages = await execute("UPDATE public.res_many SET note = 'x' WHERE id <= 3")
    const last = messages[messages.length - 1]
    expect(last.error ?? '').toBe('')
    expect(last.rowCount).toBe(3)
    expect(rowsOf(messages)).toEqual([])
  })

  it('runs a multi-statement batch of changes (the grid commits its edits this way)', async () => {
    const messages = await execute("UPDATE public.res_many SET note = 'y' WHERE id = 1;\nUPDATE public.res_many SET note = 'z' WHERE id = 2")
    expect(messages[messages.length - 1].error ?? '').toBe('')
    const check = await execute('SELECT note FROM public.res_many WHERE id <= 2 ORDER BY id')
    expect(rowsOf(check)).toEqual([['y'], ['z']])
  })

  it('returns an error with its line', async () => {
    const messages = await execute('SELECT 1\nFROM no_such_table')
    const last = messages[messages.length - 1]
    expect(last.error).toContain('ERROR at Line 2')
    expect(rowsOf(messages)).toEqual([])
  })
})
