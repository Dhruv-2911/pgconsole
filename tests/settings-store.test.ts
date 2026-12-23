import { mkdtemp, rm, readFile, writeFile, readdir } from 'fs/promises'
import os from 'os'
import path from 'path'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  initSettingsStore,
  listServers,
  listAIProviders,
  resetSettingsStoreForTest,
  upsertServer,
  deleteServer,
  setServerDatabases,
  mutateSettings,
  SettingsValidationError,
  upsertAIProvider,
  deleteAIProvider,
  getPgDumpPath,
  setPgDumpPath,
  type ServerInput,
  type AIProviderInput,
} from '../server/lib/settings/store'
import { loadKeyfileCipher } from '../server/lib/settings/secrets'
import { getConfigMode, getConnections, getAIProviders, getAIConfig, isAuthEnabled } from '../server/lib/config'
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

const SERVER: ServerInput = { name: 'Prod', host: '10.0.0.5', port: 5432, username: 'app_ro', password: 's3cret' }

async function reinit(): Promise<void> {
  resetSettingsStoreForTest()
  await initSettingsStore(tmp)
}

describe('unreadable AI key', () => {
  it('flags an API key that cannot be decrypted, and leaves it out of the live provider', async () => {
    await writeSettings({
      version: 1, cipher: 'keyfile', servers: [],
      ai_providers: [{ id: 'p-1', vendor: 'openai', name: null, model: 'gpt-4o', base_url: null, api_key: 'AAAA.BBBB.CCCC' }],
    })

    await initSettingsStore(tmp)

    expect(listAIProviders()[0]).toMatchObject({ has_api_key: true, api_key_unreadable: true })
    expect(getAIProviders()[0].api_key).toBeUndefined()
  })
})

describe('upsertServer', () => {
  it('creates a server with a new id, no databases yet, and an encrypted password', async () => {
    await initSettingsStore(tmp)

    const view = await upsertServer(SERVER)

    expect(view).toMatchObject({ name: 'Prod', host: '10.0.0.5', port: 5432, username: 'app_ro', databases: [], has_password: true })
    expect(view.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(view).not.toHaveProperty('password')
    expect(await readFile(settingsPath(), 'utf8')).not.toContain('s3cret')
  })

  it('defaults the maintenance database to postgres and ssl_mode to prefer', async () => {
    await initSettingsStore(tmp)

    const view = await upsertServer(SERVER)

    expect(view).toMatchObject({ maintenance_database: 'postgres', ssl_mode: 'prefer' })
  })

  it('trims name, host and username', async () => {
    await initSettingsStore(tmp)

    const view = await upsertServer({ ...SERVER, name: '  Prod  ', host: ' 10.0.0.5 ', username: ' app_ro ' })

    expect(view).toMatchObject({ name: 'Prod', host: '10.0.0.5', username: 'app_ro' })
  })

  it('keeps the stored password when the update leaves it undefined', async () => {
    await initSettingsStore(tmp)
    const { id } = await upsertServer(SERVER)
    await setServerDatabases(id, ['app'])

    await upsertServer({ ...SERVER, id, name: 'Prod EU', password: undefined })

    expect(getConnections()[0]).toMatchObject({ name: 'Prod EU / app', password: 's3cret' })
  })

  it('clears the stored password when the update sets it to null', async () => {
    await initSettingsStore(tmp)
    const { id } = await upsertServer(SERVER)
    await setServerDatabases(id, ['app'])

    const view = await upsertServer({ ...SERVER, id, password: null })

    expect(view.has_password).toBe(false)
    expect(getConnections()[0].password).toBeUndefined()
  })

  it('treats an empty password as clearing it', async () => {
    await initSettingsStore(tmp)
    const { id } = await upsertServer(SERVER)

    const view = await upsertServer({ ...SERVER, id, password: '' })

    expect(view.has_password).toBe(false)
  })

  it('replaces the stored password when the update gives a new one', async () => {
    await initSettingsStore(tmp)
    const { id } = await upsertServer(SERVER)
    await setServerDatabases(id, ['app'])

    await upsertServer({ ...SERVER, id, password: 'n3w' })

    expect(getConnections()[0].password).toBe('n3w')
    expect(await readFile(settingsPath(), 'utf8')).not.toContain('n3w')
  })

  it.each([
    ['port', { port: 0 }],
    ['port', { port: 65536 }],
    ['port', { port: 5432.5 }],
    ['host', { host: '   ' }],
    ['name', { name: '' }],
    ['username', { username: '' }],
    ['ssl_mode', { ssl_mode: 'sometimes' }],
    ['maintenance_database', { maintenance_database: ' ' }],
    ['color', { color: 'blue' }],
  ])('rejects an invalid %s and leaves the file unchanged', async (field, override) => {
    await initSettingsStore(tmp)
    const before = await readFile(settingsPath(), 'utf8')

    const attempt = upsertServer({ ...SERVER, ...override })

    await expect(attempt).rejects.toBeInstanceOf(SettingsValidationError)
    await expect(attempt).rejects.toMatchObject({ field })
    expect(await readFile(settingsPath(), 'utf8')).toBe(before)
    expect(listServers()).toEqual([])
  })

  it('rejects an update for a server that does not exist', async () => {
    await initSettingsStore(tmp)

    await expect(upsertServer({ ...SERVER, id: 'missing' })).rejects.toThrow('Server not found: missing')
  })

  it('persists two concurrent creates', async () => {
    await initSettingsStore(tmp)

    await Promise.all([upsertServer(SERVER), upsertServer({ ...SERVER, name: 'Dev', host: '10.0.0.6' })])
    await reinit()

    expect(listServers().map((s) => s.name).sort()).toEqual(['Dev', 'Prod'])
  })
})

describe('setServerDatabases', () => {
  it('turns each database into a connection, sorted and de-duplicated, and keeps the ids after a restart', async () => {
    await initSettingsStore(tmp)
    const { id } = await upsertServer(SERVER)

    await setServerDatabases(id, ['app', 'analytics', 'app'])
    const before = getConnections().map((c) => c.id)
    await reinit()

    expect(before).toEqual([`${id}/analytics`, `${id}/app`])
    expect(getConnections().map((c) => c.id)).toEqual(before)
    expect(getConnections().every((c) => c.lazy)).toBe(true)
  })

  it('rejects an empty database name', async () => {
    await initSettingsStore(tmp)
    const { id } = await upsertServer(SERVER)

    await expect(setServerDatabases(id, ['app', ''])).rejects.toMatchObject({ field: 'databases' })
  })

  it('rejects an unknown server', async () => {
    await initSettingsStore(tmp)

    await expect(setServerDatabases('missing', ['app'])).rejects.toThrow('Server not found: missing')
  })
})

describe('deleteServer', () => {
  it('removes the server and its connections', async () => {
    await initSettingsStore(tmp)
    const { id } = await upsertServer(SERVER)
    await setServerDatabases(id, ['app'])

    await deleteServer(id)

    expect(listServers()).toEqual([])
    expect(getConnections()).toEqual([])
  })

  it('rejects an unknown server', async () => {
    await initSettingsStore(tmp)

    await expect(deleteServer('missing')).rejects.toThrow('Server not found: missing')
  })
})

describe('mutateSettings', () => {
  it('rejects before the store is initialized', async () => {
    await expect(mutateSettings(() => {})).rejects.toThrow('not initialized')
  })

  it('leaves settings unchanged when the change throws', async () => {
    await initSettingsStore(tmp)
    await upsertServer(SERVER)
    const before = await readFile(settingsPath(), 'utf8')

    await expect(mutateSettings((draft) => {
      draft.servers = []
      throw new Error('boom')
    })).rejects.toThrow('boom')

    expect(listServers()).toHaveLength(1)
    expect(await readFile(settingsPath(), 'utf8')).toBe(before)
  })
})

const OPENAI: AIProviderInput = { vendor: 'openai', model: 'gpt-4o', api_key: 'sk-test' }
const OLLAMA: AIProviderInput = { vendor: 'openai-compatible', name: 'Local Ollama', model: 'llama3.1', base_url: 'http://localhost:11434/v1' }

describe('upsertAIProvider', () => {
  it('saves a provider; the live config gets the key, the view and the file do not', async () => {
    await initSettingsStore(tmp)

    const view = await upsertAIProvider(OPENAI)

    expect(getAIProviders()).toEqual([expect.objectContaining({ id: view.id, vendor: 'openai', model: 'gpt-4o', api_key: 'sk-test' })])
    expect(view).toMatchObject({ vendor: 'openai', model: 'gpt-4o', has_api_key: true, api_key_unreadable: false })
    expect(view).not.toHaveProperty('api_key')
    expect(await readFile(settingsPath(), 'utf8')).not.toContain('sk-test')
  })

  it('accepts an OpenAI-compatible provider without a key', async () => {
    await initSettingsStore(tmp)

    const view = await upsertAIProvider(OLLAMA)

    expect(view).toMatchObject({ vendor: 'openai-compatible', base_url: 'http://localhost:11434/v1', has_api_key: false })
  })

  it('ignores base_url for hosted vendors', async () => {
    await initSettingsStore(tmp)

    const view = await upsertAIProvider({ ...OPENAI, base_url: 'http://example.com' })

    expect(view.base_url).toBeNull()
  })

  it('keeps the stored key when an update leaves it undefined', async () => {
    await initSettingsStore(tmp)
    const { id } = await upsertAIProvider(OPENAI)

    await upsertAIProvider({ id, vendor: 'openai', model: 'gpt-4o-mini' })

    expect(getAIProviders()[0]).toMatchObject({ model: 'gpt-4o-mini', api_key: 'sk-test' })
  })

  it.each([
    ['a second provider for the same vendor', 'vendor', [OPENAI], { ...OPENAI, api_key: 'sk-other' }],
    ['an unknown vendor', 'vendor', [], { ...OPENAI, vendor: 'mistral' as AIProviderInput['vendor'] }],
    ['an empty model', 'model', [], { ...OPENAI, model: ' ' }],
    ['OpenAI-compatible without base_url', 'base_url', [], { ...OLLAMA, base_url: undefined }],
    ['OpenAI-compatible with a non-http base_url', 'base_url', [], { ...OLLAMA, base_url: 'ftp://models.example' }],
    ['a hosted vendor without a key', 'api_key', [], { vendor: 'anthropic', model: 'claude-sonnet-4' }],
  ] as const)('rejects %s and leaves the file unchanged', async (_label, field, existing, input) => {
    await initSettingsStore(tmp)
    for (const p of existing) await upsertAIProvider(p)
    const before = await readFile(settingsPath(), 'utf8')

    const attempt = upsertAIProvider(input)

    await expect(attempt).rejects.toBeInstanceOf(SettingsValidationError)
    await expect(attempt).rejects.toMatchObject({ field })
    expect(await readFile(settingsPath(), 'utf8')).toBe(before)
  })

  it('rejects clearing the key of a hosted vendor', async () => {
    await initSettingsStore(tmp)
    const { id } = await upsertAIProvider(OPENAI)

    await expect(upsertAIProvider({ ...OPENAI, id, api_key: null })).rejects.toMatchObject({ field: 'api_key' })
  })

  it('rejects an update for a provider that does not exist', async () => {
    await initSettingsStore(tmp)

    await expect(upsertAIProvider({ ...OPENAI, id: 'missing' })).rejects.toThrow('AI provider not found: missing')
  })
})

describe('deleteAIProvider', () => {
  it('removes the provider; deleting the last one turns AI off', async () => {
    await initSettingsStore(tmp)
    const { id } = await upsertAIProvider(OPENAI)

    await deleteAIProvider(id)

    expect(listAIProviders()).toEqual([])
    expect(getAIConfig()).toBeUndefined()
  })

  it('rejects an unknown provider', async () => {
    await initSettingsStore(tmp)

    await expect(deleteAIProvider('missing')).rejects.toThrow('AI provider not found: missing')
  })
})

describe('the pg_dump path', () => {
  it('is none in a file written before it existed, and none before the store is initialized', async () => {
    expect(getPgDumpPath()).toBeUndefined()
    await writeSettings({ version: 1, cipher: 'keyfile', servers: [await serverRecord()], ai_providers: [] })

    await initSettingsStore(tmp)

    expect(getPgDumpPath()).toBeUndefined()
    expect(listServers()).toHaveLength(1)
  })

  it('is kept in the file, survives a restart, and clears', async () => {
    await initSettingsStore(tmp)

    await setPgDumpPath('/opt/pg/bin/pg_dump')
    expect(JSON.parse(await readFile(settingsPath(), 'utf8')).pg_dump_path).toBe('/opt/pg/bin/pg_dump')
    resetSettingsStoreForTest()
    await initSettingsStore(tmp)
    expect(getPgDumpPath()).toBe('/opt/pg/bin/pg_dump')

    await setPgDumpPath(undefined)
    expect(getPgDumpPath()).toBeUndefined()
    expect(JSON.parse(await readFile(settingsPath(), 'utf8'))).not.toHaveProperty('pg_dump_path')
  })
})
