import { mkdtemp, rm, readFile, writeFile, readdir } from 'fs/promises'
import os from 'os'
import path from 'path'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { initSettingsStore, listServers, listAIProviders, resetSettingsStoreForTest } from '../server/lib/settings/store'
import { loadKeyfileCipher } from '../server/lib/settings/secrets'
import { getConfigMode, getConnections, getAIProviders, isAuthEnabled } from '../server/lib/config'
import { getUserPermissions } from '../server/lib/iam'

let tmp: string

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'pgconsole-store-'))
  resetSettingsStoreForTest()
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rm(tmp, { recursive: true, force: true })
})

const settingsPath = () => path.join(tmp, 'settings.json')

async function writeSettings(value: unknown): Promise<void> {
  await writeFile(settingsPath(), typeof value === 'string' ? value : JSON.stringify(value, null, 2))
}

async function serverRecord(overrides: Record<string, unknown> = {}) {
  const cipher = await loadKeyfileCipher(tmp)
  return {
    id: 'srv-1',
    name: 'Prod',
    host: '10.0.0.5',
    port: 5432,
    username: 'app_ro',
    password: cipher.encrypt('s3cret'),
    maintenance_database: 'postgres',
    ssl_mode: 'prefer',
    ssl_ca: null,
    ssl_cert: null,
    ssl_key: null,
    color: null,
    databases: ['app'],
    ...overrides,
  }
}

describe('initSettingsStore', () => {
  it('creates an empty version 1 settings file in a fresh data dir', async () => {
    await initSettingsStore(tmp)

    expect(JSON.parse(await readFile(settingsPath(), 'utf8'))).toEqual({
      version: 1, cipher: 'keyfile', servers: [], ai_providers: [],
    })
    expect(listServers()).toEqual([])
  })

  it('applies the settings as the live config in settings mode', async () => {
    await initSettingsStore(tmp)

    expect(getConfigMode()).toBe('settings')
    expect(getConnections()).toEqual([])
    expect(isAuthEnabled()).toBe(false)
  })

  it('reads an existing file and exposes its databases as connections with decrypted passwords', async () => {
    await writeSettings({ version: 1, cipher: 'keyfile', servers: [await serverRecord()], ai_providers: [] })

    await initSettingsStore(tmp)

    expect(getConnections().map((c) => [c.id, c.password])).toEqual([['srv-1/app', 's3cret']])
  })

  it('grants every permission on settings connections, because auth is off', async () => {
    await writeSettings({ version: 1, cipher: 'keyfile', servers: [await serverRecord()], ai_providers: [] })

    await initSettingsStore(tmp)

    expect(getUserPermissions('anyone', 'srv-1/app')).toEqual(
      new Set(['read', 'write', 'ddl', 'admin', 'explain', 'execute', 'export'])
    )
  })

  it('moves a file that is not JSON aside and starts empty', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await writeSettings('{ not json')

    await initSettingsStore(tmp)

    const moved = (await readdir(tmp)).filter((f) => f.startsWith('settings.json.corrupt-'))
    expect(moved).toHaveLength(1)
    expect(await readFile(path.join(tmp, moved[0]), 'utf8')).toBe('{ not json')
    expect(listServers()).toEqual([])
  })

  it('moves a file with an invalid shape aside and starts empty', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await writeSettings({ version: 1, cipher: 'keyfile', servers: 'nope', ai_providers: [] })

    await initSettingsStore(tmp)

    expect((await readdir(tmp)).some((f) => f.startsWith('settings.json.corrupt-'))).toBe(true)
    expect(listServers()).toEqual([])
  })

  it('refuses a file written by a newer version and leaves it untouched', async () => {
    const newer = JSON.stringify({ version: 2, cipher: 'keyfile', servers: [], ai_providers: [], future: true })
    await writeSettings(newer)

    await expect(initSettingsStore(tmp)).rejects.toThrow('newer version')

    expect(await readFile(settingsPath(), 'utf8')).toBe(newer)
    expect((await readdir(tmp)).some((f) => f.includes('corrupt'))).toBe(false)
  })
})

describe('listServers / listAIProviders', () => {
  it('throws before the store is initialized', () => {
    expect(() => listServers()).toThrow('not initialized')
  })

  it('never includes the password, only whether one is stored', async () => {
    await writeSettings({ version: 1, cipher: 'keyfile', servers: [await serverRecord()], ai_providers: [] })

    await initSettingsStore(tmp)

    const [view] = listServers()
    expect(view).not.toHaveProperty('password')
    expect(view).toMatchObject({ id: 'srv-1', has_password: true, password_unreadable: false })
  })

  it('flags a password that cannot be decrypted, and leaves it out of the connection', async () => {
    await writeSettings({ version: 1, cipher: 'keyfile', servers: [await serverRecord({ password: 'AAAA.BBBB.CCCC' })], ai_providers: [] })

    await initSettingsStore(tmp)

    expect(listServers()[0]).toMatchObject({ has_password: true, password_unreadable: true })
    expect(getConnections()[0].password).toBeUndefined()
  })

  it('reports AI providers without their keys', async () => {
    const cipher = await loadKeyfileCipher(tmp)
    await writeSettings({
      version: 1, cipher: 'keyfile', servers: [],
      ai_providers: [{ id: 'p-1', vendor: 'openai', name: null, model: 'gpt-4o', base_url: null, api_key: cipher.encrypt('sk-test') }],
    })

    await initSettingsStore(tmp)

    const [view] = listAIProviders()
    expect(view).not.toHaveProperty('api_key')
    expect(view).toMatchObject({ id: 'p-1', vendor: 'openai', has_api_key: true, api_key_unreadable: false })
    expect(getAIProviders()[0].api_key).toBe('sk-test')
  })
})
