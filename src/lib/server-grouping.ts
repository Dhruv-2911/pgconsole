interface GroupableConnection {
  database: string
  serverId: string
  serverName: string
}

export interface ServerGroup<T extends GroupableConnection> {
  serverId: string
  serverName: string
  connections: T[]
}

export interface GroupedConnections<T extends GroupableConnection> {
  groups: ServerGroup<T>[]
  ungrouped: T[]
}

export interface ServerDiscoveryStatus {
  lastRefreshedAt: string
  lastError: string
}

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base' })

// Settings-mode connections grouped under their server (servers, then databases, in name
// order). TOML connections have no server and stay ungrouped, in their original order.
export function groupConnectionsByServer<T extends GroupableConnection>(connections: T[]): GroupedConnections<T> {
  const groups = new Map<string, ServerGroup<T>>()
  const ungrouped: T[] = []
  for (const conn of connections) {
    if (!conn.serverId) {
      ungrouped.push(conn)
      continue
    }
    let group = groups.get(conn.serverId)
    if (!group) {
      group = { serverId: conn.serverId, serverName: conn.serverName, connections: [] }
      groups.set(conn.serverId, group)
    }
    group.connections.push(conn)
  }
  for (const group of groups.values()) {
    group.connections.sort((a, b) => byName(a.database, b.database))
  }
  const sorted = [...groups.values()].sort((a, b) => byName(a.serverName, b.serverName) || a.serverId.localeCompare(b.serverId))
  return { groups: sorted, ungrouped }
}

// Whether opening a database should refresh its server's database list in the background.
// At most once per session: the backend's status resets only when it restarts, so a page
// reload doesn't refresh again, and a failed attempt is not retried until the user asks.
export function shouldAutoRefresh(
  serverId: string,
  status: ServerDiscoveryStatus | undefined,
  requestedThisSession: ReadonlySet<string>,
): boolean {
  if (!serverId || !status || requestedThisSession.has(serverId)) return false
  return !status.lastRefreshedAt && !status.lastError
}

// What the picker's Ping tests: in settings mode only the open database's server, so one
// click never contacts every saved server. TOML connections have no server and are all
// tested, as before.
export function connectionsToPing<T extends { id: string; serverId: string }>(connections: T[], openConnectionId: string): T[] {
  const open = connections.find((c) => c.id === openConnectionId)
  if (open?.serverId) return connections.filter((c) => c.serverId === open.serverId)
  return connections.filter((c) => !c.serverId)
}
