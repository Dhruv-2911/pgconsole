import { mkdtemp, rm } from 'fs/promises'
import net from 'net'
import os from 'os'
import path from 'path'
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { createPromiseClient, createRouterTransport, ConnectError, Code, type HandlerContext } from '@connectrpc/connect'
// First, as server/index.ts loads it: connection-service and connect.ts import each other.
import '../server/connect'
import { ConnectionService } from '../src/gen/connection_connect'
import { SettingsService } from '../src/gen/settings_connect'
import { connectionServiceHandlers } from '../server/services/connection-service'
import { settingsServiceHandlers } from '../server/services/settings-service'
import { initSettingsStore, listServers, resetSettingsStoreForTest, setServerDatabases, upsertServer } from '../server/lib/settings/store'
import { loadConfigFromString } from '../server/lib/config'
import { startDemoDatabase, stopDemoDatabase } from '../server/lib/demo'

// server/connect.ts sets the request's user; settings mode has no login, so it's the guest.
// The in-process transport passes no context values, so set it here.
const guestValues = new Map([['user', { email: 'guest', name: 'Guest' }]]) as unknown as HandlerContext['values']
const asGuest = <I, O>(handler: (req: I, context: HandlerContext) => O) =>
  (req: I, context: HandlerContext) => handler(req, { ...context, values: guestValues })

const transport = createRouterTransport(({ service }) => {
  service(ConnectionService, {
    listConnections: asGuest(connectionServiceHandlers.listConnections!),
    listServerDatabases: asGuest(connectionServiceHandlers.listServerDatabases!),
  })
  service(SettingsService, settingsServiceHandlers)
})
const connections = createPromiseClient(ConnectionService, transport)
const settings = createPromiseClient(SettingsService, transport)
const listDatabases = (serverId: string) => connections.listServerDatabases({ serverId })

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

// A fake Postgres server that counts connections and rejects each login the way a real
// server does (an ErrorResponse; a bare close makes postgres.js retry).
async function countingServer() {
  let connectionCount = 0
  const fields = Buffer.from('SFATAL\0C28P01\0Mpassword authentication failed\0\0')
  const header = Buffer.alloc(5)
  header.write('E', 0)
  header.writeInt32BE(fields.length + 4, 1)
  const authFailed = Buffer.concat([header, fields])
  const server = net.createServer((socket) => {
    connectionCount++
    socket.once('data', () => socket.end(authFailed))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as net.AddressInfo
  return { port, connections: () => connectionCount, close: () => new Promise((resolve) => server.close(resolve)) }
}

async function rejection(call: Promise<unknown>): Promise<ConnectError> {
  try {
    await call
  } catch (err) {
    return ConnectError.from(err)
  }
  throw new Error('expected the call to fail')
}

describe('ListServerDatabases outside settings mode', () => {
  it('fails with FailedPrecondition, since TOML connections have no server', async () => {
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

    const err = await rejection(listDatabases('prod'))

    expect(err.code).toBe(Code.FailedPrecondition)
  })
})

describe('ListServerDatabases in settings mode', () => {
  beforeEach(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'pgconsole-server-databases-'))
    resetSettingsStoreForTest()
    await initSettingsStore(tmp)
  })

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  // Saved through the store, as a TOML import or a restart leaves it: not yet discovered.
  const saveServer = (name: string, port: number) =>
    upsertServer({ name, host: '127.0.0.1', port, username: 'postgres', ssl_mode: 'disable' })

  it('returns NotFound for an unknown server', async () => {
    const err = await rejection(listDatabases('missing'))

    expect(err.code).toBe(Code.NotFound)
  })

  it("discovers the server's databases the first time and returns them as connections", async () => {
    const server = await saveServer('local', pglitePort)
    await setServerDatabases(server.id, ['dropped', 'postgres'])

    const res = await listDatabases(server.id)

    const ids = res.connections.map((c) => c.id)
    expect(ids).toContain(`${server.id}/postgres`)
    expect(ids).not.toContain(`${server.id}/dropped`)
    expect(res.error).toBe('')
    expect(listServers()[0].databases).toEqual(res.connections.map((c) => c.database))
    // The same connections, permissions included, that ListConnections lists for this server
    const all = await connections.listConnections({})
    expect(res.connections).toEqual(all.connections.filter((c) => c.serverId === server.id))
    expect(res.connections[0]).toMatchObject({ serverId: server.id, serverName: 'local', host: '127.0.0.1', port: pglitePort })
  })

  it('returns the saved list without discovering again once the server was discovered', async () => {
    const server = await saveServer('local', pglitePort)
    await listDatabases(server.id)
    await setServerDatabases(server.id, ['saved_only'])

    const res = await listDatabases(server.id)

    expect(res.connections.map((c) => c.id)).toEqual([`${server.id}/saved_only`])
  })

  it('contacts only the requested server', async () => {
    const other = await countingServer()
    try {
      const local = await saveServer('local', pglitePort)
      const remote = await saveServer('remote', other.port)
      await setServerDatabases(remote.id, ['app'])

      await listDatabases(local.id)

      expect(other.connections()).toBe(0)
      const { servers } = await settings.listServers({})
      expect(servers.find((s) => s.id === remote.id)).toMatchObject({ lastRefreshedAt: '', lastError: '' })
    } finally {
      await other.close()
    }
  })

  it("keeps an unreachable server's saved databases and says why it can't be reached", async () => {
    const port = await unusedPort()
    const server = await saveServer('offline', port)
    await setServerDatabases(server.id, ['app', 'postgres'])

    const res = await listDatabases(server.id)

    expect(res.connections.map((c) => c.database)).toEqual(['app', 'postgres'])
    expect(res.error).toMatch(`Can't reach 127.0.0.1:${port}`)
    expect(listServers()[0].databases).toEqual(['app', 'postgres'])
  })

  it('does not retry a failed server on its own; Refresh does, and a success clears the error', async () => {
    const fake = await countingServer()
    try {
      const server = await saveServer('flaky', fake.port)
      await setServerDatabases(server.id, ['app'])

      const first = await listDatabases(server.id)
      const second = await listDatabases(server.id)

      expect(first.error).toMatch('Authentication failed')
      expect(second.error).toBe(first.error)
      expect(fake.connections()).toBe(1)

      await upsertServer({ id: server.id, name: 'flaky', host: '127.0.0.1', port: pglitePort, username: 'postgres', ssl_mode: 'disable' })
      await settings.refreshServerDatabases({ id: server.id })
      const fixed = await listDatabases(server.id)

      expect(fixed.error).toBe('')
      expect(fixed.connections.map((c) => c.database)).toContain('postgres')
    } finally {
      await fake.close()
    }
  })
})
