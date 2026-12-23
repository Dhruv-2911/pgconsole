import { ConnectError, Code } from "@connectrpc/connect"
import type { ServiceImpl } from "@connectrpc/connect"
import { ConnectionService } from "../../src/gen/connection_connect"
import { getConnections, getConnectionById, getLabels, getConfigMode } from "../lib/config"
import type { ConnectionConfig } from "../lib/config"
import { createClient } from "../lib/db"
import { tryGetConnectionInfo, testAndCacheConnection } from "../lib/connection-cache"
import { getUserFromContext } from "../connect"
import { getAccessibleConnectionIds, getUserPermissions, requireAnyPermission, type Permission } from "../lib/iam"
import { listServers } from "../lib/settings/store"
import { getDiscoveryStatus, refreshServerDatabases } from "../lib/settings/refresh"

function toConnectionResponse(conn: ConnectionConfig, userPermissions: Set<Permission>) {
  const allLabels = getLabels()
  const connectionLabelIds = conn.labels || []
  const hydratedLabels = connectionLabelIds
    .map(labelId => allLabels.find(l => l.id === labelId))
    .filter((l): l is NonNullable<typeof l> => l !== undefined)

  const info = tryGetConnectionInfo(conn.id)

  return {
    id: conn.id,
    name: conn.name,
    description: '',
    host: conn.host,
    port: conn.port,
    database: conn.database,
    username: conn.username,
    hasPassword: !!conn.password,
    sslMode: conn.ssl_mode || 'prefer',
    labels: hydratedLabels,
    version: info.version || '',
    permissions: Array.from(userPermissions),
    color: conn.color || '',
    serverId: conn.server_id || '',
    serverName: conn.server_name || '',
  }
}

// The connections this user may open (IAM), each with the user's permissions.
function toAccessibleConnections(connections: ConnectionConfig[], email: string) {
  const accessibleIds = new Set(getAccessibleConnectionIds(email, connections.map(c => c.id)))
  return connections
    .filter(c => accessibleIds.has(c.id))
    .map(c => toConnectionResponse(c, getUserPermissions(email, c.id)))
}

export const connectionServiceHandlers: ServiceImpl<typeof ConnectionService> = {
  async listConnections(_req, context) {
    const user = await getUserFromContext(context.values)
    const connections = getConnections()

    // If no user (shouldn't happen if auth is enabled), return empty
    if (!user) {
      return { connections: [] }
    }

    // Filter connections by IAM permissions
    return { connections: toAccessibleConnections(connections, user.email) }
  },

  // Settings mode: one saved server's databases, for the picker's database dropdown. The
  // first call for a server since launch discovers its databases, contacting only that
  // server; later calls return the saved list, until Refresh discovers again.
  async listServerDatabases(req, context) {
    if (getConfigMode() !== 'settings') {
      throw new ConnectError('Saved servers exist only in settings mode', Code.FailedPrecondition)
    }
    if (!listServers().some(s => s.id === req.serverId)) {
      throw new ConnectError(`Server not found: ${req.serverId}`, Code.NotFound)
    }
    const user = await getUserFromContext(context.values)
    if (!user) {
      return { connections: [], error: '' }
    }

    if (!getDiscoveryStatus(req.serverId)) {
      await refreshServerDatabases(req.serverId)
    }
    const connections = getConnections().filter(c => c.server_id === req.serverId)
    return {
      connections: toAccessibleConnections(connections, user.email),
      error: getDiscoveryStatus(req.serverId)?.lastError ?? '',
    }
  },

  async getConnection(req, context) {
    if (!req.id) {
      throw new ConnectError('id is required', Code.InvalidArgument)
    }

    const conn = getConnectionById(req.id)
    if (!conn) {
      throw new ConnectError('Connection not found', Code.NotFound)
    }

    const user = await getUserFromContext(context.values)
    const perms = requireAnyPermission(user, req.id)

    return { connection: toConnectionResponse(conn, perms) }
  },

  async testConnection(req, context) {
    if (!req.id) {
      throw new ConnectError('id is required', Code.InvalidArgument)
    }

    const conn = getConnectionById(req.id)
    if (!conn) {
      throw new ConnectError('Connection not found', Code.NotFound)
    }

    const user = await getUserFromContext(context.values)
    requireAnyPermission(user, req.id)

    const start = Date.now()
    const client = createClient({
      host: conn.host,
      port: conn.port,
      database: conn.database,
      username: conn.username,
      password: conn.password,
      sslMode: conn.ssl_mode || 'prefer',
    }, user?.email)

    try {
      // Test connection and cache PostgreSQL version
      await testAndCacheConnection(client, req.id)

      const latencyMs = Date.now() - start

      return { success: true, error: '', latencyMs }
    } catch (err) {
      const latencyMs = Date.now() - start
      return {
        success: false,
        error: err instanceof Error ? err.message : 'Unknown error',
        latencyMs,
      }
    } finally {
      await client.end()
    }
  },
}
