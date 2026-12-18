import { mkdtemp, rm } from 'fs/promises'
import net from 'net'
import os from 'os'
import path from 'path'
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { createPromiseClient, createRouterTransport, ConnectError, Code } from '@connectrpc/connect'
import { SettingsService } from '../src/gen/settings_connect'
import { settingsServiceHandlers } from '../server/services/settings-service'
import { initSettingsStore, listServers, resetSettingsStoreForTest, setServerDatabases } from '../server/lib/settings/store'
import { getConnections, loadConfigFromString } from '../server/lib/config'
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
