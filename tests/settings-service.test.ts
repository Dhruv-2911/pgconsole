import { mkdtemp, rm } from 'fs/promises'
import net from 'net'
import os from 'os'
import path from 'path'
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { createPromiseClient, createRouterTransport, ConnectError, Code } from '@connectrpc/connect'
import { SettingsService } from '../src/gen/settings_connect'
import { settingsServiceHandlers } from '../server/services/settings-service'
import { initSettingsStore, listServers, resetSettingsStoreForTest } from '../server/lib/settings/store'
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

  it('never puts the password in a response', async () => {
    const port = await unusedPort()
    const responses = [
      await client.saveServer({ server: pglite() }),
      await client.saveServer({ server: { ...pglite(), name: 'offline', port } }),
      await client.listServers({}),
    ]

    for (const res of responses) {
      expect(res.toJsonString()).not.toContain(PASSWORD)
    }
  })
})
