import { mkdtemp, rm } from 'fs/promises'
import http from 'http'
import net from 'net'
import os from 'os'
import path from 'path'
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { createPromiseClient, createRouterTransport, ConnectError, Code } from '@connectrpc/connect'
import { SettingsService } from '../src/gen/settings_connect'
import { settingsServiceHandlers } from '../server/services/settings-service'
import { initSettingsStore, listServers, resetSettingsStoreForTest, resolveAIProviderSource, setServerDatabases } from '../server/lib/settings/store'
import { getAIProviderById, getAIProviders, getConnections, loadConfigFromString } from '../server/lib/config'
import { startDemoDatabase, stopDemoDatabase } from '../server/lib/demo'
import { setConnectionVersion, tryGetConnectionInfo } from '../server/lib/connection-cache'
import { getSchemaCache, refreshSchemaCache } from '../server/lib/schema-cache'

const PASSWORD = 'pw-secret-123'

const client = createPromiseClient(
  SettingsService,
  createRouterTransport(({ service }) => service(SettingsService, settingsServiceHandlers))
)

let pglitePort: number
let tmp: string

beforeAll(async () => {
  pglitePort = await startDemoDatabase()
}, 30_000)

afterAll(async () => {
  await stopDemoDatabase()
})

async function unusedPort(): Promise<number> {
  const server = net.createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as net.AddressInfo
  await new Promise((resolve) => server.close(resolve))
  return port
}

// A fake Postgres server that asks for a cleartext password, records it, and rejects it
// the way a real server does (an ErrorResponse; a bare close makes postgres.js retry).
async function passwordRecordingServer() {
  const passwords: string[] = []
  const fields = Buffer.from('SFATAL\0C28P01\0Mpassword authentication failed\0\0')
  const header = Buffer.alloc(5)
  header.write('E', 0)
  header.writeInt32BE(fields.length + 4, 1)
  const authFailed = Buffer.concat([header, fields])
  const server = net.createServer((socket) => {
    let started = false
    socket.on('data', (chunk) => {
      if (!started) {
        started = true
        socket.write(Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 3]))  // AuthenticationCleartextPassword
      } else if (chunk[0] === 0x70) {  // PasswordMessage: 'p', length, password, NUL
        passwords.push(chunk.subarray(5, chunk.length - 1).toString())
        socket.end(authFailed)
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as net.AddressInfo
  return { port, passwords, close: () => new Promise((resolve) => server.close(resolve)) }
}

async function rejection(call: Promise<unknown>): Promise<ConnectError> {
  try {
    await call
  } catch (err) {
    return ConnectError.from(err)
  }
  throw new Error('expected the call to fail')
}

describe('outside settings mode', () => {
  beforeEach(async () => {
    await loadConfigFromString(`
[[connections]]
id = "prod"
name = "Prod"
host = "localhost"
port = 5432
database = "postgres"
username = "postgres"
lazy = true
`)
  })

  it('refuses every call with FailedPrecondition', async () => {
    const calls = [
      client.listServers({}),
      client.saveServer({ server: { name: 'x', host: 'localhost', port: 5432, username: 'postgres' } }),
      client.deleteServer({ id: 'any' }),
      client.testServer({ server: { host: 'localhost', port: 5432, username: 'postgres' } }),
      client.refreshServerDatabases({ id: 'any' }),
      client.importToml({ content: '' }),
      client.listAIProviders({}),
      client.saveAIProvider({ provider: { vendor: 'openai', model: 'gpt-4o', apiKey: 'sk-x' } }),
      client.deleteAIProvider({ id: 'any' }),
      client.setDefaultAIProvider({ id: 'any' }),
      client.listAIModels({ provider: { vendor: 'openai', apiKey: 'sk-x' } }),
      client.testAIProvider({ provider: { vendor: 'openai', model: 'gpt-4o', apiKey: 'sk-x' } }),
    ]

    for (const call of calls) {
      const err = await rejection(call)
      expect(err.code).toBe(Code.FailedPrecondition)
      expect(err.rawMessage).toBe('Settings are managed by pgconsole.toml')
    }
  })
})

describe('in settings mode', () => {
  beforeEach(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'pgconsole-service-'))
    resetSettingsStoreForTest()
    await initSettingsStore(tmp)
  })

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  const pglite = () => ({ name: 'local', host: '127.0.0.1', port: pglitePort, username: 'postgres', password: PASSWORD, sslMode: 'disable' })

  it('saves a server, then discovers and keeps its databases', async () => {
    const res = await client.saveServer({ server: pglite() })

    expect(res.discovery?.ok).toBe(true)
    expect(res.discovery?.error).toBe('')
    expect(res.discovery?.databaseCount).toBe(res.server?.databases.length)
    expect(res.server?.databases).toContain('postgres')
    expect(res.server?.lastRefreshedAt).not.toBe('')
    expect(listServers()[0].databases).toContain('postgres')
    expect(getConnections().map((c) => c.id)).toContain(`${res.server?.id}/postgres`)
  })

  it('still saves the server when discovery fails, and returns a plain error', async () => {
    const port = await unusedPort()

    const res = await client.saveServer({ server: { ...pglite(), port } })

    expect(res.discovery?.ok).toBe(false)
    expect(res.discovery?.error).toMatch(`Can't reach 127.0.0.1:${port}`)
    expect(res.server?.databases).toEqual([])
    expect(res.server?.lastError).toBe(res.discovery?.error)
    expect(listServers()).toHaveLength(1)
  })

  it('lists saved servers with their discovery status', async () => {
    const saved = await client.saveServer({ server: pglite() })

    const { servers } = await client.listServers({})

    expect(servers).toHaveLength(1)
    expect(servers[0]).toMatchObject({
      id: saved.server?.id,
      name: 'local',
      host: '127.0.0.1',
      port: pglitePort,
      username: 'postgres',
      hasPassword: true,
      maintenanceDatabase: 'postgres',
      sslMode: 'disable',
      lastRefreshedAt: saved.server?.lastRefreshedAt,
      lastError: '',
    })
  })

  it('names a server after its host when the name is empty', async () => {
    const res = await client.saveServer({ server: { ...pglite(), name: '' } })

    expect(res.server?.name).toBe('127.0.0.1')
  })

  it('keeps the saved password when none is sent, and clears it when "" is sent', async () => {
    const { server } = await client.saveServer({ server: pglite() })

    const kept = await client.saveServer({ server: { ...pglite(), id: server?.id, password: undefined } })
    expect(kept.server?.hasPassword).toBe(true)

    const cleared = await client.saveServer({ server: { ...pglite(), id: server?.id, password: '' } })
    expect(cleared.server?.hasPassword).toBe(false)
  })

  it('returns InvalidArgument naming the field for invalid input', async () => {
    const err = await rejection(client.saveServer({ server: { ...pglite(), host: '' } }))

    expect(err.code).toBe(Code.InvalidArgument)
    expect(err.metadata.get('settings-field')).toBe('host')
    expect(listServers()).toEqual([])
  })

  it('names the host, not the name, when both are empty', async () => {
    const err = await rejection(client.saveServer({ server: { ...pglite(), name: '', host: '' } }))

    expect(err.metadata.get('settings-field')).toBe('host')
  })

  it('returns NotFound for an unknown server', async () => {
    const save = await rejection(client.saveServer({ server: { ...pglite(), id: 'missing' } }))
    const del = await rejection(client.deleteServer({ id: 'missing' }))

    expect(save.code).toBe(Code.NotFound)
    expect(del.code).toBe(Code.NotFound)
  })

  it('deletes a server and its connections', async () => {
    const { server } = await client.saveServer({ server: pglite() })

    await client.deleteServer({ id: server?.id })

    expect(listServers()).toEqual([])
    expect(getConnections()).toEqual([])
    expect((await client.listServers({})).servers).toEqual([])
  })

  it('clears the connection and schema caches of the affected connections on save and delete', async () => {
    const { server } = await client.saveServer({ server: pglite() })
    const id = `${server?.id}/postgres`
    const details = { host: '127.0.0.1', port: pglitePort, database: 'postgres', username: 'postgres', password: undefined, sslMode: 'disable' }
    const fillCaches = async () => {
      setConnectionVersion(id, '17')
      await refreshSchemaCache(id, details, ['public'], '17')
    }

    await fillCaches()
    await client.saveServer({ server: { ...pglite(), id: server?.id } })
    expect(tryGetConnectionInfo(id).version).toBeUndefined()
    expect(await getSchemaCache(id)).toBeNull()

    await fillCaches()
    await client.deleteServer({ id: server?.id })
    expect(tryGetConnectionInfo(id).version).toBeUndefined()
    expect(await getSchemaCache(id)).toBeNull()
  })

  it('tests a server without saving it', async () => {
    const res = await client.testServer({ server: pglite() })

    expect(res.ok).toBe(true)
    expect(res.version).toMatch(/^\d+/)
    expect(res.databases).toContain('postgres')
    expect(res.error).toBe('')
    expect(listServers()).toEqual([])
  })

  it('returns a plain error when a test cannot connect', async () => {
    const port = await unusedPort()

    const res = await client.testServer({ server: { ...pglite(), port } })

    expect(res.ok).toBe(false)
    expect(res.error).toMatch(`Can't reach 127.0.0.1:${port}`)
    expect(res.databases).toEqual([])
  })

  it('tests an edited server with its saved password when no password is sent', async () => {
    const fake = await passwordRecordingServer()
    try {
      const { server } = await client.saveServer({ server: { ...pglite(), port: await unusedPort() } })

      await client.testServer({ server: { ...pglite(), id: server?.id, port: fake.port, password: undefined } })
      await client.testServer({ server: { ...pglite(), id: server?.id, port: fake.port, password: 'typed-in-form' } })

      expect(fake.passwords).toEqual([PASSWORD, 'typed-in-form'])
    } finally {
      await fake.close()
    }
  })

  it('returns InvalidArgument naming the field when testing invalid input', async () => {
    const err = await rejection(client.testServer({ server: { ...pglite(), port: 0 } }))

    expect(err.code).toBe(Code.InvalidArgument)
    expect(err.metadata.get('settings-field')).toBe('port')
  })

  it('replaces the database list on refresh, and clears the caches of dropped databases only', async () => {
    const { server } = await client.saveServer({ server: pglite() })
    const id = server!.id
    await setServerDatabases(id, ['dropped', 'postgres'])
    setConnectionVersion(`${id}/dropped`, '17')
    setConnectionVersion(`${id}/postgres`, '17')

    const res = await client.refreshServerDatabases({ id })

    expect(res.ok).toBe(true)
    expect(res.databases).toContain('postgres')
    expect(res.databases).not.toContain('dropped')
    expect(listServers()[0].databases).toEqual(res.databases)
    expect(tryGetConnectionInfo(`${id}/dropped`).version).toBeUndefined()
    expect(tryGetConnectionInfo(`${id}/postgres`).version).toBe('17')
    const [listed] = (await client.listServers({})).servers
    expect(listed.lastRefreshedAt).not.toBe('')
    expect(listed.lastError).toBe('')
  })

  it('keeps the last database list when a refresh fails, and records the error', async () => {
    const saved = await client.saveServer({ server: pglite() })
    const before = saved.server!.databases
    await client.saveServer({ server: { ...pglite(), id: saved.server?.id, port: await unusedPort() } })

    const res = await client.refreshServerDatabases({ id: saved.server?.id })

    expect(res.ok).toBe(false)
    expect(res.error).toMatch("Can't reach 127.0.0.1")
    expect(res.databases).toEqual(before)
    expect(listServers()[0].databases).toEqual(before)
    const [listed] = (await client.listServers({})).servers
    expect(listed.lastError).toBe(res.error)
    expect(listed.lastRefreshedAt).toBe(saved.server?.lastRefreshedAt)
  })

  it('returns NotFound when refreshing an unknown server', async () => {
    const err = await rejection(client.refreshServerDatabases({ id: 'missing' }))

    expect(err.code).toBe(Code.NotFound)
  })

  it('imports a pgconsole.toml and returns the report, without contacting any server', async () => {
    const res = await client.importToml({ content: `
[[connections]]
id = "app"
name = "App"
host = "127.0.0.1"
port = ${pglitePort}
database = "app"
username = "postgres"

[[users]]
email = "a@example.com"
password = "x"
` })

    expect(res).toMatchObject({ serversCreated: 1, serversMerged: 0, databasesAdded: 1, aiProvidersImported: 0 })
    expect(res.skipped.map((s) => s.section)).toContain('users')
    const [listed] = (await client.listServers({})).servers
    expect(listed.databases).toEqual(['app'])
    expect(listed.lastRefreshedAt).toBe('')
    expect(listed.lastError).toBe('')
  })

  it('returns InvalidArgument for a file that is not a valid pgconsole.toml', async () => {
    const err = await rejection(client.importToml({ content: '[[connections]]\nid = ' }))

    expect(err.code).toBe(Code.InvalidArgument)
    expect(listServers()).toEqual([])
  })

  it('never puts the password in a response', async () => {
    const port = await unusedPort()
    const responses = [
      await client.saveServer({ server: pglite() }),
      await client.saveServer({ server: { ...pglite(), name: 'offline', port } }),
      await client.listServers({}),
      await client.testServer({ server: { ...pglite(), port } }),
      await client.refreshServerDatabases({ id: listServers()[1].id }),
    ]

    for (const res of responses) {
      expect(res.toJsonString()).not.toContain(PASSWORD)
    }
  })
})

describe('AI providers in settings mode', () => {
  const OPENAI_KEY = 'sk-test-openai-key-12345'

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'pgconsole-ai-service-'))
    resetSettingsStoreForTest()
    await initSettingsStore(tmp)
  })

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  const openai = (overrides = {}) => ({ vendor: 'openai', model: 'gpt-4o', apiKey: OPENAI_KEY, ...overrides })

  it('saves a provider, which the AI features then use, and lists it without the key', async () => {
    const { provider } = await client.saveAIProvider({ provider: openai() })
    const { providers } = await client.listAIProviders({})

    expect(providers).toHaveLength(1)
    expect(providers[0]).toMatchObject({ id: provider?.id, vendor: 'openai', name: 'OpenAI', model: 'gpt-4o', baseUrl: '', hasApiKey: true, apiKeyUnreadable: false })
    expect(getAIProviderById(provider!.id)).toMatchObject({ vendor: 'openai', model: 'gpt-4o', api_key: OPENAI_KEY })
  })

  it("names a provider after its vendor, or an OpenAI-compatible one after its endpoint's host", async () => {
    const gemini = await client.saveAIProvider({ provider: { vendor: 'google', model: 'gemini-2.5-pro', apiKey: 'g-key-1234' } })
    const ollama = await client.saveAIProvider({ provider: { vendor: 'openai-compatible', model: 'llama3.2', baseUrl: 'http://localhost:11434/v1' } })
    const named = await client.saveAIProvider({ provider: { vendor: 'anthropic', model: 'claude-x', apiKey: 'a-key-1234', name: 'Work Claude' } })

    expect([gemini.provider?.name, ollama.provider?.name, named.provider?.name]).toEqual(['Google Gemini', 'localhost:11434', 'Work Claude'])
    expect(ollama.provider).toMatchObject({ baseUrl: 'http://localhost:11434/v1', hasApiKey: false })
  })

  it('keeps the saved key when none is sent, replaces it when one is, and clears it when "" is sent', async () => {
    const { provider } = await client.saveAIProvider({ provider: { vendor: 'openai-compatible', model: 'm', baseUrl: 'http://localhost:11434/v1', apiKey: 'first-key-123' } })
    const id = provider!.id

    await client.saveAIProvider({ provider: { vendor: 'openai-compatible', model: 'm2', baseUrl: 'http://localhost:11434/v1', id } })
    expect(getAIProviderById(id)).toMatchObject({ model: 'm2', api_key: 'first-key-123' })

    await client.saveAIProvider({ provider: { vendor: 'openai-compatible', model: 'm2', baseUrl: 'http://localhost:11434/v1', id, apiKey: 'second-key-456' } })
    expect(getAIProviderById(id)?.api_key).toBe('second-key-456')

    const cleared = await client.saveAIProvider({ provider: { vendor: 'openai-compatible', model: 'm2', baseUrl: 'http://localhost:11434/v1', id, apiKey: '' } })
    expect(cleared.provider?.hasApiKey).toBe(false)
    expect(getAIProviderById(id)?.api_key).toBeUndefined()
  })

  it.each([
    ['a second provider for the same vendor', [openai()], openai({ model: 'o3' }), 'vendor'],
    ['a missing key for a built-in vendor', [], { vendor: 'anthropic', model: 'claude-x' }, 'api_key'],
    ['an endpoint that is not http(s)', [], { vendor: 'openai-compatible', model: 'm', baseUrl: 'ftp://example.com' }, 'base_url'],
    ['a missing endpoint for OpenAI-compatible', [], { vendor: 'openai-compatible', model: 'm' }, 'base_url'],
    ['a missing model', [], openai({ model: '' }), 'model'],
    ['an unknown vendor', [], { vendor: 'acme', model: 'm', apiKey: 'k-123' }, 'vendor'],
  ])('rejects %s with InvalidArgument naming the field', async (_label, existing, input, field) => {
    for (const p of existing) await client.saveAIProvider({ provider: p })

    const err = await rejection(client.saveAIProvider({ provider: input }))

    expect(err.code).toBe(Code.InvalidArgument)
    expect(err.metadata.get('settings-field')).toBe(field)
  })

  it('returns NotFound for an unknown provider', async () => {
    const calls = [
      client.saveAIProvider({ provider: openai({ id: 'missing' }) }),
      client.deleteAIProvider({ id: 'missing' }),
      client.setDefaultAIProvider({ id: 'missing' }),
    ]

    for (const call of calls) expect((await rejection(call)).code).toBe(Code.NotFound)
  })

  it('makes a provider the default by moving it first, for the AI features and the list', async () => {
    await client.saveAIProvider({ provider: openai() })
    await client.saveAIProvider({ provider: { vendor: 'anthropic', model: 'claude-x', apiKey: 'a-key-1234' } })
    const google = await client.saveAIProvider({ provider: { vendor: 'google', model: 'gemini-2.5-pro', apiKey: 'g-key-1234' } })

    await client.setDefaultAIProvider({ id: google.provider?.id })

    expect(getAIProviders().map((p) => p.vendor)).toEqual(['google', 'openai', 'anthropic'])
    expect((await client.listAIProviders({})).providers.map((p) => p.vendor)).toEqual(['google', 'openai', 'anthropic'])
  })

  it('deletes a provider', async () => {
    const { provider } = await client.saveAIProvider({ provider: openai() })

    await client.deleteAIProvider({ id: provider?.id })

    expect(getAIProviders()).toEqual([])
    expect((await client.listAIProviders({})).providers).toEqual([])
  })

  it('never puts a key in a response', async () => {
    const responses = [
      await client.saveAIProvider({ provider: openai() }),
      await client.saveAIProvider({ provider: { vendor: 'openai-compatible', model: 'm', baseUrl: 'http://localhost:11434/v1', apiKey: 'compat-key-789' } }),
      await client.listAIProviders({}),
    ]

    for (const res of responses) {
      expect(res.toJsonString()).not.toContain(OPENAI_KEY)
      expect(res.toJsonString()).not.toContain('compat-key-789')
    }
  })
})

describe('AI model lists and tests in settings mode', () => {
  const SAVED_KEY = 'nvapi-saved-fake-key-123'
  let fake: http.Server
  let endpoint: string
  let seen: Array<{ path: string; authorization?: string }>
  let reply: (path: string, res: http.ServerResponse) => void

  const send = (res: http.ServerResponse, body: unknown, status = 200) =>
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
  const completion = { id: 'c1', object: 'chat.completion', created: 1, model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] }

  beforeAll(async () => {
    fake = http.createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        seen.push({ path: req.url ?? '', authorization: req.headers.authorization })
        reply(req.url ?? '', res)
      })
    })
    await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve))
    endpoint = `http://127.0.0.1:${(fake.address() as net.AddressInfo).port}/v1`
  })

  afterAll(async () => {
    fake.closeAllConnections()
    await new Promise((resolve) => fake.close(resolve))
  })

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'pgconsole-ai-models-'))
    resetSettingsStoreForTest()
    await initSettingsStore(tmp)
    seen = []
    reply = (p, res) => (p.endsWith('/models') ? send(res, { data: [{ id: 'qwen/qwen4-35b-a3b' }, { id: 'z-ai/glm-5.3-flash' }] }) : send(res, completion))
  })

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  const saveCompatible = async () =>
    (await client.saveAIProvider({ provider: { vendor: 'openai-compatible', model: 'qwen/qwen4-35b-a3b', baseUrl: endpoint, apiKey: SAVED_KEY } })).provider!

  it('lists models with the saved key when editing without retyping it, and with a typed key otherwise', async () => {
    const saved = await saveCompatible()

    const withSaved = await client.listAIModels({ provider: { id: saved.id, vendor: 'openai-compatible', baseUrl: endpoint } })
    await client.listAIModels({ provider: { id: saved.id, vendor: 'openai-compatible', baseUrl: endpoint, apiKey: 'typed-key-456' } })

    expect(withSaved).toMatchObject({ ok: true, noList: false, error: '' })
    expect(withSaved.models.map((m) => [m.id, m.displayName])).toEqual([['qwen/qwen4-35b-a3b', 'qwen/qwen4-35b-a3b'], ['z-ai/glm-5.3-flash', 'z-ai/glm-5.3-flash']])
    expect(seen.map((s) => s.authorization)).toEqual([`Bearer ${SAVED_KEY}`, 'Bearer typed-key-456'])
  })

  it('sends no key when the key field was cleared', async () => {
    const saved = await saveCompatible()

    await client.listAIModels({ provider: { id: saved.id, vendor: 'openai-compatible', baseUrl: endpoint, apiKey: '' } })

    expect(seen[0].authorization).toBeUndefined()
  })

  it("never uses a saved key for a different vendor's request", async () => {
    const saved = await saveCompatible()

    const source = resolveAIProviderSource({ id: saved.id, vendor: 'anthropic', model: 'claude-x' })

    expect(source).toEqual({ vendor: 'anthropic', baseUrl: undefined, apiKey: undefined })
  })

  it('reports an endpoint without a model list as no_list, so the user types the model', async () => {
    reply = (_p, res) => res.writeHead(404).end('Not Found')

    const res = await client.listAIModels({ provider: { vendor: 'openai-compatible', baseUrl: endpoint } })

    expect(res).toMatchObject({ ok: false, noList: true, models: [], error: 'This endpoint has no model list. Type the model name.' })
  })

  it('tests the provider with the saved key and reports the latency', async () => {
    const saved = await saveCompatible()

    const res = await client.testAIProvider({ provider: { id: saved.id, vendor: 'openai-compatible', baseUrl: endpoint, model: 'z-ai/glm-5.3-flash' } })

    expect(res.ok).toBe(true)
    expect(res.latencyMs).toBeGreaterThanOrEqual(0)
    expect(seen).toEqual([{ path: '/v1/chat/completions', authorization: `Bearer ${SAVED_KEY}` }])
  })

  it('reports a rejected key in plain words, without the key', async () => {
    reply = (_p, res) => send(res, { status: 403, title: 'Forbidden', detail: 'Authorization failed' }, 403)

    const res = await client.testAIProvider({ provider: { vendor: 'openai-compatible', baseUrl: endpoint, model: 'm', apiKey: SAVED_KEY } })

    expect(res).toMatchObject({ ok: false, error: 'The API key was rejected (HTTP 403). Check the key.' })
    expect(res.toJsonString()).not.toContain(SAVED_KEY)
  })

  it('returns InvalidArgument naming the field for a missing model or a bad endpoint', async () => {
    const noModel = await rejection(client.testAIProvider({ provider: { vendor: 'openai-compatible', baseUrl: endpoint, model: ' ' } }))
    const badEndpoint = await rejection(client.listAIModels({ provider: { vendor: 'openai-compatible', baseUrl: 'not a url' } }))

    expect([noModel.code, noModel.metadata.get('settings-field')]).toEqual([Code.InvalidArgument, 'model'])
    expect([badEndpoint.code, badEndpoint.metadata.get('settings-field')]).toEqual([Code.InvalidArgument, 'base_url'])
  })

  it('never puts a key in a response', async () => {
    const saved = await saveCompatible()
    const responses = [
      await client.listAIModels({ provider: { id: saved.id, vendor: 'openai-compatible', baseUrl: endpoint } }),
      await client.testAIProvider({ provider: { id: saved.id, vendor: 'openai-compatible', baseUrl: endpoint, model: 'm' } }),
    ]

    for (const res of responses) expect(res.toJsonString()).not.toContain(SAVED_KEY)
  })
})
