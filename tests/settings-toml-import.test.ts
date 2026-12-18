import { mkdtemp, rm, readFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  initSettingsStore,
  listServers,
  listAIProviders,
  resetSettingsStoreForTest,
  upsertServer,
  setServerDatabases,
  upsertAIProvider,
} from '../server/lib/settings/store'
import { importFromToml } from '../server/lib/settings/toml-import'
import { getConnections, getAIProviders } from '../server/lib/config'

let tmp: string

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'pgconsole-import-'))
  resetSettingsStoreForTest()
  await initSettingsStore(tmp)
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

const settingsPath = () => path.join(tmp, 'settings.json')

function connection(id: string, fields: Record<string, string | number> = {}): string {
  const all = { name: id, host: 'db.internal', port: 5432, database: id, username: 'svc', password: 'imp0rted-pw', ...fields }
  const lines = Object.entries(all).map(([k, v]) => `${k} = ${typeof v === 'number' ? v : JSON.stringify(v)}`)
  return `[[connections]]\nid = "${id}"\n${lines.join('\n')}\n`
}

// Three databases on db.internal as svc, plus one on a replica as ro
const FLEET = [
  connection('app', { name: 'App' }),
  connection('analytics', { name: 'Analytics' }),
  connection('billing', { name: 'Billing' }),
  connection('reporting', { name: 'Reporting replica', host: 'replica.internal', port: 5433, username: 'ro', color: '#22aa55' }),
].join('\n')

const AI = `
[[ai.providers]]
id = "gpt"
vendor = "openai"
model = "gpt-4o"
api_key = "sk-imported"

[[ai.providers]]
id = "gpt-mini"
vendor = "openai"
model = "gpt-4o-mini"
api_key = "sk-imported-2"

[[ai.providers]]
id = "ollama"
name = "Local"
vendor = "openai-compatible"
model = "llama3.1"
base_url = "http://localhost:11434/v1"
`

describe('importFromToml: connections', () => {
  it('groups connections that share host, port, user, password and SSL into one server', async () => {
    const report = await importFromToml(FLEET)

    expect(report).toMatchObject({ servers_created: 2, servers_merged: 0, databases_added: 4 })
    expect(listServers().map((s) => [s.name, s.host, s.port, s.username, s.databases])).toEqual([
      ['svc@db.internal:5432', 'db.internal', 5432, 'svc', ['analytics', 'app', 'billing']],
      ['Reporting replica', 'replica.internal', 5433, 'ro', ['reporting']],
    ])
    expect(getConnections()).toHaveLength(4)
  })

  it('keeps the color of the first connection in a group', async () => {
    await importFromToml(FLEET)

    expect(listServers().find((s) => s.host === 'replica.internal')?.color).toBe('#22aa55')
  })

  it('makes connections with different passwords separate servers', async () => {
    const toml = connection('a', { password: 'one' }) + '\n' + connection('b', { password: 'two' })

    const report = await importFromToml(toml)

    expect(report.servers_created).toBe(2)
    expect(listServers().map((s) => s.name)).toEqual(['a', 'b'])
  })

  it('merges into an existing server with the same host, port and user, keeping its password', async () => {
    const { id } = await upsertServer({ name: 'Mine', host: 'db.internal', port: 5432, username: 'svc', password: 'mine' })
    await setServerDatabases(id, ['app'])

    const report = await importFromToml(FLEET)

    expect(report).toMatchObject({ servers_created: 1, servers_merged: 1, databases_added: 3 })
    const mine = listServers().find((s) => s.id === id)
    expect(mine).toMatchObject({ name: 'Mine', databases: ['analytics', 'app', 'billing'] })
    expect(getConnections().find((c) => c.id === `${id}/app`)?.password).toBe('mine')
  })

  it('creates no duplicates when the same file is imported twice', async () => {
    await importFromToml(FLEET)

    const second = await importFromToml(FLEET)

    expect(second).toMatchObject({ servers_created: 0, servers_merged: 2, databases_added: 0 })
    expect(listServers()).toHaveLength(2)
  })

  it('imports the repository test config cleanly', async () => {
    const report = await importFromToml(await readFile(path.join(__dirname, 'pgconsole.test.toml'), 'utf8'))

    expect(report.servers_created).toBe(1)
    expect(listServers()[0]).toMatchObject({ name: 'Test Connection', databases: ['postgres'] })
  })
})

describe('importFromToml: AI providers', () => {
  it('imports the first provider per vendor and reports the rest as skipped', async () => {
    const report = await importFromToml(AI)

    expect(report.ai_providers_imported).toBe(2)
    expect(report.skipped).toContainEqual({ section: 'ai.providers.gpt-mini', reason: expect.stringContaining('openai') })
    expect(getAIProviders().map((p) => [p.vendor, p.name, p.model, p.api_key])).toEqual([
      ['openai', 'gpt', 'gpt-4o', 'sk-imported'],
      ['openai-compatible', 'Local', 'llama3.1', undefined],
    ])
  })

  it('keeps a provider already in settings for the same vendor', async () => {
    await upsertAIProvider({ vendor: 'openai', model: 'gpt-4.1', api_key: 'sk-mine' })

    const report = await importFromToml(AI)

    expect(report.ai_providers_imported).toBe(1)
    expect(report.skipped).toContainEqual({ section: 'ai.providers.gpt', reason: expect.stringContaining('already') })
    expect(getAIProviders().find((p) => p.vendor === 'openai')?.api_key).toBe('sk-mine')
  })
})

describe('importFromToml: skipped sections', () => {
  it('reports login, users, permission rules and agents as skipped', async () => {
    const toml = await readFile(path.join(__dirname, 'pgconsole.test.toml'), 'utf8') + `
[[groups]]
id = "dba"
name = "DBAs"
members = ["test@example.com"]

[[agents]]
id = "bot"
token = "pgc_bot"
`
    const report = await importFromToml(toml)

    expect(report.skipped.map((s) => s.section)).toEqual(expect.arrayContaining(['auth', 'users', 'groups', 'iam', 'agents']))
  })

  it('reports general settings, branding, labels and per-connection timeouts as skipped', async () => {
    const toml = `
[general]
external_url = "https://pgconsole.example.com"

[general.banner]
text = "Staging"

[general.audit]
retention_days = 30

[branding]
logo = "https://example.com/logo.svg"

[[labels]]
id = "prod"
name = "Production"
color = "#ff0000"

${connection('app', { lock_timeout: '5s', statement_timeout: '30s' })}`

    const report = await importFromToml(toml)

    expect(report.skipped.map((s) => s.section)).toEqual(expect.arrayContaining([
      'general.external_url', 'general.banner', 'general.audit', 'branding', 'labels',
      'connections.app.lock_timeout', 'connections.app.statement_timeout',
    ]))
  })
})

describe('importFromToml: safety', () => {
  it('stores imported passwords and API keys encrypted', async () => {
    await importFromToml(FLEET + AI)

    const raw = await readFile(settingsPath(), 'utf8')
    expect(raw).not.toContain('imp0rted-pw')
    expect(raw).not.toContain('sk-imported')
  })

  it('rejects invalid TOML with the TOML validation error and changes nothing', async () => {
    const before = await readFile(settingsPath(), 'utf8')

    await expect(importFromToml('[[connections]]\nid = "x"\n')).rejects.toThrow(/Connection/)

    expect(await readFile(settingsPath(), 'utf8')).toBe(before)
    expect(listServers()).toEqual([])
    expect(listAIProviders()).toEqual([])
  })
})
