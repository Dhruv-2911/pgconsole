import { describe, it, expect } from 'vitest'
import { readServersFile, writeServersFile, TransferError, type ServerEntry } from '../server/lib/settings/transfer'

const prod: ServerEntry = {
  name: 'prod',
  host: 'db.example.com',
  port: 5432,
  username: 'app',
  maintenance_database: 'postgres',
  ssl_mode: 'require',
  color: '#ef4444',
  ssl_ca: '/etc/ssl/ca.crt',
  ssl_cert: null,
  ssl_key: null,
  databases: ['app', 'reporting'],
}
const local: ServerEntry = {
  name: 'local',
  host: '127.0.0.1',
  port: 5433,
  username: 'postgres',
  maintenance_database: 'postgres',
  ssl_mode: 'disable',
  color: null,
  ssl_ca: null,
  ssl_cert: null,
  ssl_key: null,
  databases: [],
}
const PASSPHRASE = 'correct horse battery'
const now = new Date('2026-12-21T10:00:00.000Z')

interface FileJson {
  format: string
  version: number
  exported_at: string
  servers: Record<string, unknown>[]
  passwords: { kdf: Record<string, unknown>; [field: string]: unknown }
}

// Edits the parsed file and writes it back, as someone changing the file by hand would.
function edit(content: string, change: (file: FileJson) => void): string {
  const file = JSON.parse(content) as FileJson
  change(file)
  return JSON.stringify(file)
}

describe('writeServersFile without passwords', () => {
  it('writes the servers and nothing secret', async () => {
    const content = await writeServersFile([prod, local], { now })
    const file = JSON.parse(content) as FileJson
    expect(file.format).toBe('pgconsole-servers')
    expect(file.version).toBe(1)
    expect(file.exported_at).toBe('2026-12-21T10:00:00.000Z')
    expect(file.servers.map((s) => s.ref)).toEqual(['1', '2'])
    expect('passwords' in file).toBe(false)
  })

  it('reads back the same servers, with SSL paths, color and databases', async () => {
    const read = await readServersFile(await writeServersFile([prod, local], { now }))
    expect(read.entries).toEqual([prod, local])
    expect(read.hasPasswords).toBe(false)
    expect(read.passwords).toBeUndefined()
  })
})

describe('writeServersFile with passwords', () => {
  it('reads the passwords back with the passphrase, matched to their servers', async () => {
    const content = await writeServersFile([prod, local], { passwords: ['prod-secret', null], passphrase: PASSPHRASE, now })
    expect(content).not.toContain('prod-secret')
    const read = await readServersFile(content, PASSPHRASE)
    expect(read.entries).toEqual([prod, local])
    expect(read.hasPasswords).toBe(true)
    expect(read.passwords).toEqual(['prod-secret', undefined])
  })

  it('still lists the servers without the passphrase', async () => {
    const content = await writeServersFile([prod], { passwords: ['prod-secret'], passphrase: PASSPHRASE, now })
    const read = await readServersFile(content)
    expect(read.entries).toEqual([prod])
    expect(read.hasPasswords).toBe(true)
    expect(read.passwords).toBeUndefined()
  })

  it('refuses a passphrase shorter than 8 characters', async () => {
    await expect(writeServersFile([prod], { passwords: ['prod-secret'], passphrase: 'short', now })).rejects.toThrow(
      'The passphrase must be at least 8 characters',
    )
  })
})

describe('readServersFile refuses passwords it cannot trust', () => {
  const WRONG = 'The passphrase is wrong, or the file was changed after export'

  it('refuses a wrong passphrase', async () => {
    const content = await writeServersFile([prod], { passwords: ['prod-secret'], passphrase: PASSPHRASE, now })
    await expect(readServersFile(content, 'not the passphrase')).rejects.toThrow(WRONG)
  })

  it('refuses the passwords when a server was changed, so they cannot go to another host', async () => {
    const content = await writeServersFile([prod], { passwords: ['prod-secret'], passphrase: PASSPHRASE, now })
    const changed = edit(content, (file) => { file.servers[0].host = 'attacker.example.com' })
    await expect(readServersFile(changed, PASSPHRASE)).rejects.toThrow(WRONG)
  })

  it.each(['iv', 'tag', 'ciphertext'])('refuses a changed %s', async (field) => {
    const content = await writeServersFile([prod], { passwords: ['prod-secret'], passphrase: PASSPHRASE, now })
    const changed = edit(content, (file) => {
      const bytes = Buffer.from(file.passwords[field] as string, 'base64')
      bytes[0] ^= 1
      file.passwords[field] = bytes.toString('base64')
    })
    await expect(readServersFile(changed, PASSPHRASE)).rejects.toThrow(WRONG)
  })
})

describe('readServersFile refuses files it does not understand', () => {
  it('refuses text that is not JSON', async () => {
    await expect(readServersFile('not json')).rejects.toThrow("This file isn't a pgconsole servers file")
  })

  it('points a pgconsole.toml to its own import', async () => {
    const toml = '[[connections]]\nid = "main"\nhost = "localhost"\ndatabase = "app"\nusername = "app"\n'
    await expect(readServersFile(toml)).rejects.toThrow('Import pgconsole.toml')
  })

  it('refuses another format', async () => {
    await expect(readServersFile(JSON.stringify({ format: 'something-else', version: 1, servers: [] }))).rejects.toThrow(
      "This file isn't a pgconsole servers file",
    )
  })

  it('refuses a newer version', async () => {
    const content = edit(await writeServersFile([prod], { now }), (file) => { file.version = 2 })
    await expect(readServersFile(content)).rejects.toThrow('newer pgconsole')
  })

  it('names a malformed server', async () => {
    const content = edit(await writeServersFile([prod, local], { now }), (file) => { file.servers[1].port = '5433' })
    await expect(readServersFile(content)).rejects.toThrow('server 2')
  })
})

describe('readServersFile limits', () => {
  it('refuses a file over 1 MB before reading it', async () => {
    await expect(readServersFile(' '.repeat(1_000_001))).rejects.toThrow('larger than 1 MB')
  })

  it('refuses more than 1,000 servers', async () => {
    const content = edit(await writeServersFile([local], { now }), (file) => {
      file.servers = Array.from({ length: 1001 }, (_, i) => ({ ...file.servers[0], ref: String(i + 1) }))
    })
    await expect(readServersFile(content)).rejects.toThrow('more than 1,000 servers')
  })

  it.each([
    { N: 2 ** 20, r: 8, p: 1 },
    { N: 2 ** 17, r: 32, p: 1 },
    { N: 2 ** 17, r: 8, p: 4 },
  ])('refuses scrypt settings above the limits (%o) without deriving a key', async (kdf) => {
    const content = edit(await writeServersFile([prod], { passwords: ['prod-secret'], passphrase: PASSPHRASE, now }), (file) => {
      Object.assign(file.passwords.kdf, kdf)
    })
    const started = Date.now()
    await expect(readServersFile(content, PASSPHRASE)).rejects.toThrow('encryption settings')
    expect(Date.now() - started).toBeLessThan(100)
  })
})

describe('TransferError', () => {
  it('is what every refusal throws', async () => {
    await expect(readServersFile('not json')).rejects.toBeInstanceOf(TransferError)
  })
})
