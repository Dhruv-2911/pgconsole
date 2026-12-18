import { randomUUID } from 'crypto'
import { parseConfig, type Config, type ConnectionConfig } from '../config'
import { mutateSettings, type StoredServer } from './store'

export interface SkippedSection {
  section: string
  reason: string
}

export interface TomlImportReport {
  servers_created: number
  servers_merged: number
  databases_added: number
  ai_providers_imported: number
  skipped: SkippedSection[]
}

const NO_LOGIN = 'settings mode has no login'
const LOCAL_ONLY = 'not available in settings mode yet'

// One-time import of an existing pgconsole.toml into settings. The TOML is validated with
// the same rules as --config; nothing changes unless the whole import succeeds.
export async function importFromToml(content: string): Promise<TomlImportReport> {
  const config = parseConfig(content)

  return mutateSettings((draft, cipher) => {
    const report: TomlImportReport = {
      servers_created: 0,
      servers_merged: 0,
      databases_added: 0,
      ai_providers_imported: 0,
      skipped: skippedSections(config),
    }

    // Only merge into servers that were already saved, so two groups in this file that
    // differ only by password stay separate servers
    const existingServers = [...draft.servers]
    for (const group of groupConnections(config.connections)) {
      const first = group[0]
      const databases = group.map((c) => c.database)
      const match = existingServers.find((s) => s.host === first.host && s.port === first.port && s.username === first.username)
      if (match) {
        const added = databases.filter((d) => !match.databases.includes(d))
        match.databases = [...new Set([...match.databases, ...added])].sort()
        report.servers_merged++
        report.databases_added += new Set(added).size
        continue
      }
      const server: StoredServer = {
        id: randomUUID(),
        name: group.length === 1 ? first.name : `${first.username}@${first.host}:${first.port}`,
        host: first.host,
        port: first.port,
        username: first.username,
        password: first.password ? cipher.encrypt(first.password) : null,
        maintenance_database: 'postgres',
        ssl_mode: first.ssl_mode ?? 'prefer',
        ssl_ca: first.ssl_ca ?? null,
        ssl_cert: first.ssl_cert ?? null,
        ssl_key: first.ssl_key ?? null,
        color: first.color ?? null,
        databases: [...new Set(databases)].sort(),
      }
      draft.servers.push(server)
      report.servers_created++
      report.databases_added += server.databases.length
    }

    const vendorsBefore = new Set(draft.ai_providers.map((p) => p.vendor))
    for (const p of config.ai?.providers ?? []) {
      if (draft.ai_providers.some((existing) => existing.vendor === p.vendor)) {
        report.skipped.push({
          section: `ai.providers.${p.id}`,
          reason: vendorsBefore.has(p.vendor)
            ? `a ${p.vendor} provider already exists in settings`
            : `only one provider per vendor; kept the first ${p.vendor} provider`,
        })
        continue
      }
      draft.ai_providers.push({
        id: randomUUID(),
        vendor: p.vendor,
        name: p.name ?? p.id,
        model: p.model,
        base_url: p.vendor === 'openai-compatible' ? p.base_url ?? null : null,
        api_key: p.api_key ? cipher.encrypt(p.api_key) : null,
      })
      report.ai_providers_imported++
    }

    return report
  })
}

// Connections that share everything needed to log in are one server; their databases differ.
function groupConnections(connections: ConnectionConfig[]): ConnectionConfig[][] {
  const groups = new Map<string, ConnectionConfig[]>()
  for (const c of connections) {
    const key = JSON.stringify([c.host, c.port, c.username, c.password ?? null, c.ssl_mode ?? 'prefer', c.ssl_ca ?? null, c.ssl_cert ?? null, c.ssl_key ?? null])
    groups.set(key, [...(groups.get(key) ?? []), c])
  }
  return [...groups.values()]
}

function skippedSections(config: Config): SkippedSection[] {
  const skipped: SkippedSection[] = []
  const skip = (section: string, reason: string) => skipped.push({ section, reason })

  if (config.auth) skip('auth', NO_LOGIN)
  if (config.users.length > 0) skip('users', NO_LOGIN)
  if (config.groups.length > 0) skip('groups', NO_LOGIN)
  if (config.iam.length > 0) skip('iam', 'settings mode has no permission rules; every connection has full access')
  if (config.agents.length > 0) skip('agents', `MCP agents are ${LOCAL_ONLY}`)
  if (config.labels.length > 0) skip('labels', `connection labels are ${LOCAL_ONLY}`)
  if (config.external_url) skip('general.external_url', 'settings mode only serves this machine')
  if (config.banner) skip('general.banner', `the banner is ${LOCAL_ONLY}`)
  if (config.audit) skip('general.audit', `audit retention is ${LOCAL_ONLY}`)
  if (config.branding) skip('branding', `branding is ${LOCAL_ONLY}`)
  for (const c of config.connections) {
    if (c.lock_timeout) skip(`connections.${c.id}.lock_timeout`, `per-connection timeouts are ${LOCAL_ONLY}`)
    if (c.statement_timeout) skip(`connections.${c.id}.statement_timeout`, `per-connection timeouts are ${LOCAL_ONLY}`)
  }
  return skipped
}
