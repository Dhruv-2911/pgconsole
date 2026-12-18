import { readFileSync } from 'fs'
import path from 'path'
import { describe, it, expect, beforeEach } from 'vitest'
import {
  parseConfig,
  loadConfigFromString,
  loadDemoConfig,
  setLoadedConfig,
  getConfigMode,
  isDemoMode,
  isAuthEnabled,
  getConnections,
  getAIProviders,
  VALID_SSL_MODES,
  VALID_VENDORS,
  type Config,
} from '../server/lib/config'

const TEST_TOML = readFileSync(path.join(__dirname, 'pgconsole.test.toml'), 'utf-8')

const OTHER_TOML = `
[[connections]]
id = "other"
name = "Other"
host = "db.example.com"
port = 5433
database = "app"
username = "app"
`

function settingsConfig(): Config {
  return {
    users: [], groups: [], labels: [], agents: [], iam: [],
    connections: [{ id: 'srv/app', name: 'Srv / app', host: '127.0.0.1', port: 5432, database: 'app', username: 'u', lazy: true }],
    ai: { providers: [{ id: 'p1', vendor: 'openai', model: 'gpt-4o', api_key: 'sk-test' }] },
  }
}

describe('parseConfig', () => {
  beforeEach(async () => {
    await loadConfigFromString(TEST_TOML)
  })

  it('returns the parsed config without changing the loaded config', () => {
    const parsed = parseConfig(OTHER_TOML)

    expect(parsed.connections.map((c) => c.id)).toEqual(['other'])
    expect(getConnections().map((c) => c.id)).toEqual(['test-conn'])
  })

  it('produces the same connections that loadConfigFromString loads', () => {
    const parsed = parseConfig(TEST_TOML)

    expect(parsed.connections).toEqual(getConnections())
  })

  it('throws the existing validation error for invalid TOML and leaves the loaded config alone', () => {
    const invalid = `${OTHER_TOML}\nssl_mode = "bogus"`

    expect(() => parseConfig(invalid)).toThrow('Connection other has invalid ssl_mode: bogus')
    expect(getConnections().map((c) => c.id)).toEqual(['test-conn'])
  })
})

describe('getConfigMode', () => {
  it('is toml after loadConfigFromString', async () => {
    await loadConfigFromString(TEST_TOML)

    expect(getConfigMode()).toBe('toml')
    expect(isDemoMode()).toBe(false)
  })

  it('is demo after loadDemoConfig', () => {
    loadDemoConfig(54321)

    expect(getConfigMode()).toBe('demo')
    expect(isDemoMode()).toBe(true)
  })

  it('is settings after setLoadedConfig, and the getters read the applied config', () => {
    setLoadedConfig(settingsConfig())

    expect(getConfigMode()).toBe('settings')
    expect(isDemoMode()).toBe(false)
    expect(isAuthEnabled()).toBe(false)
    expect(getConnections().map((c) => c.id)).toEqual(['srv/app'])
    expect(getAIProviders().map((p) => p.id)).toEqual(['p1'])
  })

  it('returns to toml when a TOML config is loaded after settings mode', async () => {
    setLoadedConfig(settingsConfig())
    await loadConfigFromString(TEST_TOML)

    expect(getConfigMode()).toBe('toml')
    expect(getConnections().map((c) => c.id)).toEqual(['test-conn'])
  })
})

describe('shared validation lists', () => {
  it('exports the SSL modes and vendors TOML validation accepts', () => {
    expect(VALID_SSL_MODES).toEqual(['disable', 'prefer', 'require', 'verify-full'])
    expect(VALID_VENDORS).toEqual(['openai', 'anthropic', 'google', 'openai-compatible'])
  })
})
