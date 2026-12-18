import net from 'net'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { discoverDatabases, testServer, describeConnectionError } from '../server/lib/settings/discovery'
import { startDemoDatabase, stopDemoDatabase } from '../server/lib/demo'
import type { ConnectionDetails } from '../server/lib/db'

let pglitePort: number

beforeAll(async () => {
  pglitePort = await startDemoDatabase()
}, 30_000)

afterAll(async () => {
  await stopDemoDatabase()
})

function details(overrides: Partial<ConnectionDetails> = {}): ConnectionDetails {
  return { host: '127.0.0.1', port: pglitePort, database: 'postgres', username: 'postgres', password: undefined, sslMode: 'disable', ...overrides }
}

async function unusedPort(): Promise<number> {
  const server = net.createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as net.AddressInfo
  await new Promise((resolve) => server.close(resolve))
  return port
}

describe('discovery against a real Postgres server (PGlite)', () => {
  it('lists the databases the login can connect to, without templates', async () => {
    const databases = await discoverDatabases(details())

    expect(databases).toContain('postgres')
    expect(databases).not.toContain('template0')
    expect(databases).not.toContain('template1')
  })

  it('reports the server version and databases when testing a server', async () => {
    const result = await testServer(details())

    expect(result.version).toMatch(/^\d+/)
    expect(result.databases).toContain('postgres')
  })

  it('fails with a refused connection when nothing listens on the port', async () => {
    const port = await unusedPort()

    const error = await discoverDatabases(details({ port })).catch((e: unknown) => e)

    expect(describeConnectionError(error, details({ port }))).toContain("Can't reach 127.0.0.1:")
  })
})

describe('describeConnectionError', () => {
  const target = details({ host: '192.168.1.20', port: 5432, password: 'hunter2-secret' })

  it.each([
    ['ECONNREFUSED', "Can't reach 192.168.1.20:5432"],
    ['EHOSTUNREACH', "Can't reach 192.168.1.20:5432"],
    ['ENETUNREACH', "Can't reach 192.168.1.20:5432"],
    ['CONNECT_TIMEOUT', 'Timed out connecting to 192.168.1.20:5432'],
  ])('explains %s and says what to check on the database machine', (code, start) => {
    const message = describeConnectionError(Object.assign(new Error('x'), { code }), target)

    expect(message.startsWith(start)).toBe(true)
    expect(message).toContain('listen_addresses')
    expect(message).toContain('pg_hba.conf')
    expect(message).toContain('port 5432')
  })

  it('explains an unknown host name', () => {
    const message = describeConnectionError(Object.assign(new Error('x'), { code: 'ENOTFOUND' }), details({ host: 'nope.invalid' }))

    expect(message).toBe("Host not found: nope.invalid. Check the host name or IP address.")
  })

  it.each([
    ['28P01', 'Authentication failed'],
    ['28000', 'The server refused this login'],
    ['3D000', 'Database "postgres" does not exist'],
    ['57014', 'The server took too long to answer'],
  ])('explains Postgres error %s', (code, start) => {
    const message = describeConnectionError(Object.assign(new Error('server said no'), { code, name: 'PostgresError' }), target)

    expect(message.startsWith(start)).toBe(true)
  })

  it('explains an SSL handshake failure and suggests another SSL mode', () => {
    const message = describeConnectionError(Object.assign(new Error('ssl3_get_record:wrong version number'), { code: 'ERR_SSL_WRONG_VERSION_NUMBER' }), target)

    expect(message).toContain('SSL')
    expect(message).toContain('prefer')
  })

  it('explains a certificate that cannot be verified', () => {
    const message = describeConnectionError(Object.assign(new Error('self signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }), target)

    expect(message).toContain('certificate')
    expect(message).toContain('require')
  })

  it('falls back to the error message, with the password removed', () => {
    const message = describeConnectionError(new Error('weird failure for hunter2-secret'), target)

    expect(message).toBe('weird failure for ***')
  })

  it('never includes the password in any message', () => {
    for (const code of ['ECONNREFUSED', 'CONNECT_TIMEOUT', '28P01', '28000', '3D000', 'ERR_SSL_X', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'OTHER']) {
      const message = describeConnectionError(Object.assign(new Error('detail hunter2-secret'), { code }), target)
      expect(message).not.toContain('hunter2-secret')
    }
  })
})
