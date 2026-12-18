import { describe, it, expect } from 'vitest'
import { buildSettingsConfig } from '../server/lib/settings/build-config'
import type { StoredSettings, StoredServer, StoredAIProvider } from '../server/lib/settings/store'

// Test double: "enc:<x>" decrypts to <x>; anything else is unreadable.
const decrypt = (ciphertext: string | null): string | undefined =>
  ciphertext?.startsWith('enc:') ? ciphertext.slice(4) : undefined

function server(overrides: Partial<StoredServer> = {}): StoredServer {
  return {
    id: 'srv-1',
    name: 'Prod',
    host: '10.0.0.5',
    port: 5432,
    username: 'app_ro',
    password: 'enc:s3cret',
    maintenance_database: 'postgres',
    ssl_mode: 'prefer',
    ssl_ca: null,
    ssl_cert: null,
    ssl_key: null,
    color: '#2f63f0',
    databases: ['analytics', 'app'],
    ...overrides,
  }
}

function provider(overrides: Partial<StoredAIProvider> = {}): StoredAIProvider {
  return { id: 'p-1', vendor: 'openai', name: null, model: 'gpt-4o', base_url: null, api_key: 'enc:sk-test', ...overrides }
}

function settings(overrides: Partial<StoredSettings> = {}): StoredSettings {
  return { version: 1, cipher: 'keyfile', servers: [], ai_providers: [], ...overrides }
}

describe('buildSettingsConfig', () => {
  it('creates one connection per server database with a stable id and readable name', () => {
    const config = buildSettingsConfig(settings({ servers: [server()] }), decrypt)

    expect(config.connections.map((c) => [c.id, c.name, c.database])).toEqual([
      ['srv-1/analytics', 'Prod / analytics', 'analytics'],
      ['srv-1/app', 'Prod / app', 'app'],
    ])
  })

  it('copies the server connection details and decrypts the password', () => {
    const [conn] = buildSettingsConfig(settings({ servers: [server({ databases: ['app'] })] }), decrypt).connections

    expect(conn).toEqual({
      id: 'srv-1/app',
      name: 'Prod / app',
      host: '10.0.0.5',
      port: 5432,
      database: 'app',
      username: 'app_ro',
      password: 's3cret',
      ssl_mode: 'prefer',
      ssl_ca: undefined,
      ssl_cert: undefined,
      ssl_key: undefined,
      color: '#2f63f0',
      lazy: true,
      server_id: 'srv-1',
      server_name: 'Prod',
    })
  })

  it('marks every connection lazy so an unreachable server cannot stop startup', () => {
    const config = buildSettingsConfig(settings({ servers: [server(), server({ id: 'srv-2', name: 'Dev' })] }), decrypt)

    expect(config.connections.every((c) => c.lazy === true)).toBe(true)
  })

  it('leaves the password out when it cannot be decrypted', () => {
    const [conn] = buildSettingsConfig(settings({ servers: [server({ password: 'garbage', databases: ['app'] })] }), decrypt).connections

    expect(conn.password).toBeUndefined()
  })

  it('creates no connections for a server whose databases are not discovered yet', () => {
    const config = buildSettingsConfig(settings({ servers: [server({ databases: [] })] }), decrypt)

    expect(config.connections).toEqual([])
  })

  it('maps AI providers with decrypted keys', () => {
    const config = buildSettingsConfig(settings({
      ai_providers: [provider(), provider({ id: 'p-2', vendor: 'openai-compatible', name: 'Ollama', model: 'llama3.1', base_url: 'http://localhost:11434/v1', api_key: null })],
    }), decrypt)

    expect(config.ai?.providers).toEqual([
      { id: 'p-1', vendor: 'openai', name: undefined, model: 'gpt-4o', api_key: 'sk-test', base_url: undefined },
      { id: 'p-2', vendor: 'openai-compatible', name: 'Ollama', model: 'llama3.1', api_key: undefined, base_url: 'http://localhost:11434/v1' },
    ])
  })

  it('leaves ai undefined when no providers are configured', () => {
    expect(buildSettingsConfig(settings(), decrypt).ai).toBeUndefined()
  })

  it('disables auth and has no users, groups, agents, labels or IAM rules', () => {
    const config = buildSettingsConfig(settings({ servers: [server()] }), decrypt)

    expect(config.auth).toBeUndefined()
    expect([config.users, config.groups, config.agents, config.labels, config.iam]).toEqual([[], [], [], [], []])
  })
})
