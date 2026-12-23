// What the chat's AI is told: the schemas asked for (not those of the connection's first
// request), and the object the user has selected. A stand-in OpenAI-compatible endpoint records
// each request's messages; the database is PGlite.
import http from 'http'
import type { AddressInfo } from 'net'
import postgres from 'postgres'
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import type { HandlerContext } from '@connectrpc/connect'
import { ExplainSQLRequest, GenerateSQLRequest, RefreshSchemaCacheRequest } from '../src/gen/ai_pb'
import '../server/connect'
import { aiServiceHandlers } from '../server/services/ai-service'
import { loadConfigFromString } from '../server/lib/config'
import { clearSchemaCache } from '../server/lib/schema-cache'
import { setConnectionVersion } from '../server/lib/connection-cache'
import { startDemoDatabase, stopDemoDatabase } from '../server/lib/demo'
import { describeFocus } from '../src/lib/ai/prompts'

type Message = { role: string; content: string }
let port: number
let endpoint: http.Server
let requests: Message[][] = []

const ctx = { values: new Map([['user', { email: 'guest', name: 'Guest' }]]), signal: new AbortController().signal } as unknown as HandlerContext
const system = (i: number) => requests[i].find((m) => m.role === 'system')?.content ?? ''
const lastUser = (i: number) => requests[i].filter((m) => m.role === 'user').at(-1)?.content ?? ''

async function withDb(statements: string) {
  const sql = postgres({ host: '127.0.0.1', port, database: 'postgres', username: 'postgres', ssl: false, max: 1, onnotice: () => {} })
  try {
    await sql.unsafe(statements)
  } finally {
    await sql.end()
  }
}

const generate = (fields: Partial<GenerateSQLRequest>) =>
  aiServiceHandlers.generateSQL!(new GenerateSQLRequest({ connectionId: 'pg', providerId: 'stub', prompt: 'count rows', ...fields }), ctx)
const explain = (fields: Partial<ExplainSQLRequest>) =>
  aiServiceHandlers.explainSQL!(new ExplainSQLRequest({ connectionId: 'pg', providerId: 'stub', sql: 'SELECT 1', ...fields }), ctx)

beforeAll(async () => {
  port = await startDemoDatabase()
  await withDb(`
    CREATE SCHEMA shop; CREATE TABLE shop.orders (id int PRIMARY KEY, total numeric);
    CREATE SCHEMA hr; CREATE TABLE hr.employees (id int PRIMARY KEY, salary numeric);
  `)
  endpoint = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      requests.push((JSON.parse(body).messages as Message[]).map((m) => ({ role: m.role, content: String(m.content) })))
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({
        id: 'x', object: 'chat.completion', created: 0, model: 'stub',
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'SELECT 1' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }))
    })
  })
  await new Promise<void>((resolve) => endpoint.listen(0, '127.0.0.1', resolve))
  loadConfigFromString(`
[[connections]]
id = "pg"
name = "PGlite"
host = "127.0.0.1"
port = ${port}
database = "postgres"
username = "postgres"
ssl_mode = "disable"
lazy = true

[[ai.providers]]
id = "stub"
vendor = "openai-compatible"
model = "stub"
base_url = "http://127.0.0.1:${(endpoint.address() as AddressInfo).port}/v1"
`)
  // As testing the connection would (the prompts name the server's version)
  setConnectionVersion('pg', '17')
}, 60_000)

afterAll(async () => {
  await new Promise((resolve) => endpoint.close(resolve))
  await stopDemoDatabase()
})

beforeEach(() => {
  requests = []
  clearSchemaCache()
})

describe('the schemas the AI is given', () => {
  it('a new conversation gets the schemas it asks for, not those of an earlier one', async () => {
    await generate({ schemas: ['shop'] })
    await generate({ schemas: ['hr'] })
    expect(system(0)).toContain('shop.orders')
    expect(system(0)).not.toContain('hr.employees')
    expect(system(1)).toContain('hr.employees')
    expect(system(1)).not.toContain('shop.orders')
  })

  it('the same schemas in another order are the same description', async () => {
    await generate({ schemas: ['shop', 'hr'] })
    await generate({ schemas: ['hr', 'shop'] })
    expect(system(1)).toBe(system(0))
    expect(system(1)).toContain('shop.orders')
    expect(system(1)).toContain('hr.employees')
  })

  it('refreshing drops every description of the connection, not only the one refreshed', async () => {
    await generate({ schemas: ['hr'] })
    await withDb('CREATE TABLE hr.payroll (employee_id int)')
    // The sidebar's ↻ refreshes the schema it shows
    await aiServiceHandlers.refreshSchemaCache!(new RefreshSchemaCacheRequest({ connectionId: 'pg', schemas: ['shop'] }), ctx)
    await generate({ schemas: ['hr'] })
    expect(system(0)).not.toContain('hr.payroll')
    expect(system(1)).toContain('hr.payroll')
  })

  it('explain gets the schemas it asks for too', async () => {
    await generate({ schemas: ['shop'] })
    await explain({ schemas: ['hr'] })
    expect(system(1)).toContain('hr.employees')
    expect(system(1)).not.toContain('shop.orders')
  })
})

describe('the selected object', () => {
  it('each message names the object selected when it was sent', async () => {
    const first = await generate({ schemas: ['shop'], prompt: 'how many rows in this table?', focus: 'shop.orders (TABLE)' })
    await generate({ schemas: ['shop'], prompt: 'and in this one?', focus: 'shop.customers (TABLE)', sessionId: first.sessionId })
    expect(lastUser(0)).toContain('how many rows in this table?')
    expect(lastUser(0)).toContain('shop.orders (TABLE)')
    expect(lastUser(1)).toContain('and in this one?')
    expect(lastUser(1)).toContain('shop.customers (TABLE)')
    expect(lastUser(1)).not.toContain('shop.orders (TABLE)')
  })

  it('explain and its follow-ups name it as well', async () => {
    const first = await explain({ schemas: ['shop'], sql: 'SELECT * FROM shop.orders', focus: 'shop.orders (TABLE)' })
    await explain({ schemas: ['shop'], sql: 'is this table indexed?', focus: 'shop.orders (TABLE)', sessionId: first.sessionId })
    expect(lastUser(0)).toContain('shop.orders (TABLE)')
    expect(lastUser(1)).toContain('is this table indexed?')
    expect(lastUser(1)).toContain('shop.orders (TABLE)')
  })

  it('without one, the message is the request as typed', async () => {
    await generate({ schemas: ['shop'], prompt: 'count orders' })
    expect(lastUser(0)).toBe('count orders')
  })
})

describe('describeFocus', () => {
  it('names objects as the schema description does', () => {
    expect(describeFocus({ schema: 'shop', name: 'orders', type: 'table' })).toBe('shop.orders (TABLE)')
    expect(describeFocus({ schema: 'shop', name: 'totals', type: 'materialized_view' })).toBe('shop.totals (MATERIALIZED VIEW)')
  })

  it('gives a function its arguments, even none', () => {
    expect(describeFocus({ schema: 'public', name: 'f', type: 'function', arguments: 'integer, text' })).toBe('public.f(integer, text) (FUNCTION)')
    expect(describeFocus({ schema: 'public', name: 'g', type: 'procedure', arguments: '' })).toBe('public.g() (PROCEDURE)')
  })

  it('is empty when nothing is selected', () => {
    expect(describeFocus(null)).toBe('')
  })
})
