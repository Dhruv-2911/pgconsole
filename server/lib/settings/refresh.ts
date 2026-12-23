import { clearConnectionCache } from '../connection-cache'
import { clearSchemaCache } from '../schema-cache'
import { describeConnectionError, discoverDatabases } from './discovery'
import { getServerConnectionDetails, listServers, setServerDatabases } from './store'

export interface DiscoveryStatus {
  lastRefreshedAt: string
  lastError: string
}

export interface RefreshResult {
  ok: boolean
  databases: string[]
  error: string
}

// In memory only: each launch starts with no status, and no server is contacted until asked.
const discoveryStatus = new Map<string, DiscoveryStatus>()

// Undefined until the server's databases are first discovered (or tried) since launch.
export function getDiscoveryStatus(id: string): DiscoveryStatus | undefined {
  return discoveryStatus.get(id)
}

export function forgetDiscoveryStatus(id: string): void {
  discoveryStatus.delete(id)
}

export function clearServerCaches(serverId: string, databases: string[]): void {
  for (const database of databases) {
    const connectionId = `${serverId}/${database}`
    clearConnectionCache(connectionId)
    clearSchemaCache(connectionId)
  }
}

function savedDatabases(id: string): string[] {
  return listServers().find((s) => s.id === id)?.databases ?? []
}

// Discover a server's databases and record the result. A failure keeps the last list:
// an offline server is not an empty one. Throws SettingsNotFoundError for an unknown server.
export async function refreshServerDatabases(id: string): Promise<RefreshResult> {
  const details = getServerConnectionDetails(id)
  const before = savedDatabases(id)
  let databases: string[]
  try {
    databases = await discoverDatabases(details)
  } catch (err) {
    const error = describeConnectionError(err, details)
    discoveryStatus.set(id, { lastRefreshedAt: discoveryStatus.get(id)?.lastRefreshedAt ?? '', lastError: error })
    return { ok: false, databases: before, error }
  }
  await setServerDatabases(id, databases)
  discoveryStatus.set(id, { lastRefreshedAt: new Date().toISOString(), lastError: '' })
  const after = savedDatabases(id)
  // Same host and login, so only a dropped database's cached version and schema are stale.
  clearServerCaches(id, before.filter((d) => !after.includes(d)))
  return { ok: true, databases: after, error: '' }
}
