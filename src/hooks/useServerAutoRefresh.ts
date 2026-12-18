import { useEffect, useRef } from 'react'
import { shouldAutoRefresh } from '@/lib/server-grouping'
import { useConnections } from './useQuery'
import { useSetting } from './useSetting'
import { useRefreshServerDatabases, useServers } from './useSettings'

// Like Navicat: refresh a server's database list in the background the first time one of
// its databases is opened, one server at a time and at most once per session. Pass '' when
// no database is open.
export function useServerAutoRefresh(openConnectionId: string) {
  const { mode } = useSetting()
  const settingsMode = mode === 'settings'
  const { data: connections } = useConnections()
  const { data: servers } = useServers(settingsMode)
  const { mutate: refresh } = useRefreshServerDatabases()
  const requested = useRef(new Set<string>())

  const serverId = connections?.find((c) => c.id === openConnectionId)?.serverId ?? ''
  const server = servers?.find((s) => s.id === serverId)

  useEffect(() => {
    if (!settingsMode) return
    const status = server && { lastRefreshedAt: server.lastRefreshedAt, lastError: server.lastError }
    if (!shouldAutoRefresh(serverId, status, requested.current)) return
    requested.current.add(serverId)
    refresh(serverId)
  }, [settingsMode, serverId, server, refresh])
}
