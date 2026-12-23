import { useState, useCallback } from 'react'
import { useNavigate } from 'react-router-dom'
import { ChevronDown, Database, AlertCircle, Loader2, Activity, RefreshCw } from 'lucide-react'
import { Tooltip, TooltipTrigger, TooltipPopup } from './ui/tooltip'
import { Menu, MenuTrigger, MenuPopup, MenuItem, MenuSeparator, MenuGroup, MenuGroupLabel } from './ui/menu'
import { Button } from './ui/button'
import { Badge } from './ui/badge'
import { useConnections, useConnectionHealth, useServerDatabases } from '../hooks/useQuery'
import { useRefreshServerDatabases } from '../hooks/useSettings'
import { connectionClient } from '../lib/connect-client'
import { useSession } from '../lib/auth-client'
import { useSetting } from '../hooks/useSetting'
import { groupConnectionsByServer } from '../lib/server-grouping'
import type { Connection } from '../gen/connection_pb'

const PERMISSION_VARIANTS: Record<string, 'default' | 'warning' | 'info' | 'muted' | 'success' | 'secondary' | 'outline'> = {
  admin: 'default',
  ddl: 'warning',
  write: 'info',
  read: 'success',
  explain: 'muted',
  execute: 'secondary',
  export: 'outline',
}

// Low to high privilege order
const PERMISSION_ORDER: string[] = ['explain', 'read', 'execute', 'export', 'write', 'ddl', 'admin']

function sortPermissions(permissions: string[]): string[] {
  return [...permissions].sort((a, b) => PERMISSION_ORDER.indexOf(a) - PERMISSION_ORDER.indexOf(b))
}

type PingResult = { loading: boolean; latencyMs?: number; error?: string }

// Ping tests each given connection; the menu shows its latency or error next to it.
function usePing() {
  const [pingResults, setPingResults] = useState<Record<string, PingResult>>({})
  const isPinging = Object.values(pingResults).some((r) => r.loading)

  const ping = useCallback((targets: Connection[]) => {
    if (isPinging) return
    const initial: Record<string, { loading: boolean }> = {}
    for (const conn of targets) {
      initial[conn.id] = { loading: true }
    }
    setPingResults(initial)

    for (const conn of targets) {
      connectionClient.testConnection({ id: conn.id }).then(
        (response) => {
          setPingResults((prev) => ({
            ...prev,
            [conn.id]: {
              loading: false,
              latencyMs: response.success ? response.latencyMs : undefined,
              error: response.error || undefined,
            },
          }))
        },
        (err) => {
          setPingResults((prev) => ({
            ...prev,
            [conn.id]: { loading: false, error: err instanceof Error ? err.message : 'Unknown error' },
          }))
        },
      )
    }
  }, [isPinging])

  return { pingResults, isPinging, ping }
}

function PingStatus({ ping }: { ping: PingResult }) {
  return (
    <span className="ml-auto pl-2 shrink-0">
      {ping.loading ? (
        <Loader2 size={14} className="animate-spin text-muted-foreground" />
      ) : ping.error ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <span className="flex items-center">
                <AlertCircle size={14} className="text-destructive" />
              </span>
            }
          />
          <TooltipPopup side="right" className="z-[100]">
            <span className="text-xs">{ping.error}</span>
          </TooltipPopup>
        </Tooltip>
      ) : (
        <span className="text-xs text-success-foreground">{ping.latencyMs}ms</span>
      )}
    </span>
  )
}

interface ConnectionSwitcherProps {
  selectedConnectionId: string
}

export function ConnectionSwitcher({ selectedConnectionId }: ConnectionSwitcherProps) {
  const navigate = useNavigate()
  const { data: connections, isLoading } = useConnections()
  const { authEnabled } = useSession()
  const { mode } = useSetting()

  // Test current connection health
  const { data: healthCheck } = useConnectionHealth(selectedConnectionId, !!selectedConnectionId)
  const isConnectionDown = healthCheck && !healthCheck.success

  const { pingResults, isPinging, ping } = usePing()

  const currentConnection = connections?.find((c) => c.id === selectedConnectionId)

  if (isLoading) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Database size={14} />
        <span>Loading...</span>
      </div>
    )
  }

  if (!connections || connections.length === 0) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Database size={14} />
        <span>No connections</span>
        {mode !== 'settings' && <span className="text-xs">
          (Check{' '}
          <a
            href="https://docs.pgconsole.com/configuration/iam-permissions"
            target="_blank"
            rel="noopener noreferrer"
            className="text-info-foreground hover:underline"
          >
            IAM permissions
          </a>
          )
        </span>}
      </div>
    )
  }

  // Settings mode: every database belongs to a saved server, picked in two dropdowns.
  // TOML connections have no server and keep the single list below.
  if (connections.some((c) => c.serverId)) {
    return <ServerDatabaseSwitcher connections={connections} selectedConnectionId={selectedConnectionId} />
  }

  const renderConnection = (conn: Connection) => {
    const pingResult = pingResults[conn.id]
    return (
      <MenuItem
        key={conn.id}
        onClick={() => navigate(`/?connectionId=${conn.id}`)}
        className={selectedConnectionId === conn.id ? 'bg-muted' : ''}
      >
        <div className="flex flex-col gap-1 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="text-sm font-medium">{conn.name}</span>
            {conn.labels && conn.labels.length > 0 && (
              <div className="flex gap-1 flex-wrap">
                {conn.labels.map((label) => (
                  <Badge
                    key={label.id}
                    size="sm"
                    variant="outline"
                    style={{ borderColor: label.color, color: label.color }}
                  >
                    {label.name}
                  </Badge>
                ))}
              </div>
            )}
            {authEnabled && conn.permissions.length > 0 && (
              <div className="flex gap-1 flex-wrap">
                {sortPermissions(conn.permissions).map((perm) => (
                  <Badge key={perm} size="sm" variant={PERMISSION_VARIANTS[perm] ?? 'muted'}>
                    {perm}
                  </Badge>
                ))}
              </div>
            )}
            {pingResult && <PingStatus ping={pingResult} />}
          </div>
          <span className="text-xs text-muted-foreground">
            {conn.username}@{conn.host}:{conn.port}/{conn.database}
          </span>
        </div>
      </MenuItem>
    )
  }

  return (
    <Menu>
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="sm"
                  className="!h-auto !py-1 !px-2 gap-1 hover:bg-transparent data-pressed:bg-transparent"
                />
              }
            />
          }
        >
          {currentConnection ? (
            <div className="flex flex-col items-start text-left gap-0.5">
              <div className="flex items-center gap-1.5">
                <span className="text-sm font-medium whitespace-nowrap">{currentConnection.name}</span>
                {isConnectionDown && (
                  <Tooltip>
                    <TooltipTrigger render={<AlertCircle className="text-destructive" size={14} />} />
                    <TooltipPopup>
                      <div className="text-sm">
                        Connection unavailable
                        {healthCheck?.error && (
                          <div className="text-xs text-muted-foreground mt-1">{healthCheck.error}</div>
                        )}
                      </div>
                    </TooltipPopup>
                  </Tooltip>
                )}
                {currentConnection.labels && currentConnection.labels.length > 0 && (
                  <div className="flex gap-1 shrink-0">
                    {currentConnection.labels.map((label) => (
                      <Badge
                        key={label.id}
                        size="sm"
                        variant="outline"
                        style={{ borderColor: label.color, color: label.color }}
                      >
                        {label.name}
                      </Badge>
                    ))}
                  </div>
                )}
                {authEnabled && currentConnection.permissions.length > 0 && (
                  <div className="flex gap-1 shrink-0">
                    {sortPermissions(currentConnection.permissions).map((perm) => (
                      <Badge key={perm} size="sm" variant={PERMISSION_VARIANTS[perm] ?? 'muted'}>
                        {perm}
                      </Badge>
                    ))}
                  </div>
                )}
              </div>
              <span className="text-xs text-muted-foreground whitespace-nowrap">
                {currentConnection.username}@{currentConnection.host}:{currentConnection.port}/{currentConnection.database}
              </span>
            </div>
          ) : (
            'Select connection'
          )}
          <ChevronDown size={14} className="shrink-0" />
        </TooltipTrigger>
        {currentConnection && (
          <TooltipPopup side="bottom">
            <div className="flex flex-col gap-1">
              <div className="flex items-center gap-2">
                <span className="font-medium">{currentConnection.name}</span>
                {currentConnection.labels && currentConnection.labels.length > 0 && (
                  <div className="flex gap-1 flex-wrap">
                    {currentConnection.labels.map((label) => (
                      <Badge
                        key={label.id}
                        size="sm"
                        variant="outline"
                        style={{ borderColor: label.color, color: label.color }}
                      >
                        {label.name}
                      </Badge>
                    ))}
                  </div>
                )}
                {authEnabled && currentConnection.permissions.length > 0 && (
                  <div className="flex gap-1 flex-wrap">
                    {sortPermissions(currentConnection.permissions).map((perm) => (
                      <Badge key={perm} size="sm" variant={PERMISSION_VARIANTS[perm] ?? 'muted'}>
                        {perm}
                      </Badge>
                    ))}
                  </div>
                )}
              </div>
              <span className="text-muted-foreground">
                {currentConnection.username}@{currentConnection.host}:{currentConnection.port}/{currentConnection.database}
              </span>
            </div>
          </TooltipPopup>
        )}
      </Tooltip>
      <MenuPopup>
        <MenuItem closeOnClick={false} onClick={() => ping(connections)} disabled={isPinging}>
          {isPinging ? <Loader2 size={14} className="animate-spin" /> : <Activity size={14} />}
          <span>Ping</span>
        </MenuItem>
        <MenuSeparator />
        {connections.map(renderConnection)}
      </MenuPopup>
    </Menu>
  )
}

const TRIGGER_CLASS = '!h-auto !py-1 !px-2 gap-1 hover:bg-transparent data-pressed:bg-transparent'
const CAPTION_CLASS = 'text-[10px] leading-3 uppercase tracking-wide text-muted-foreground'

interface ServerDatabaseSwitcherProps {
  connections: Connection[]
  selectedConnectionId: string
}

// Settings mode: a server dropdown, then a database dropdown that lists only that server's
// databases, fetched for it alone. Choosing another server opens its database dropdown;
// the open database changes only when a database is chosen.
function ServerDatabaseSwitcher({ connections, selectedConnectionId }: ServerDatabaseSwitcherProps) {
  const navigate = useNavigate()
  const current = connections.find((c) => c.id === selectedConnectionId)
  const servers = groupConnectionsByServer(connections).groups
  // A server chosen in the first dropdown, until a database on it is chosen
  const [pendingServerId, setPendingServerId] = useState<string>()
  const [databaseMenuOpen, setDatabaseMenuOpen] = useState(false)
  const serverId = pendingServerId ?? current?.serverId ?? ''
  const server = servers.find((s) => s.serverId === serverId)

  const { data, isLoading, error: loadError } = useServerDatabases(serverId)
  const refresh = useRefreshServerDatabases()
  const { data: healthCheck } = useConnectionHealth(selectedConnectionId, !!selectedConnectionId)
  const isConnectionDown = healthCheck && !healthCheck.success
  const { pingResults, isPinging, ping } = usePing()
  const databases = data?.connections ?? []
  const error = data?.error || loadError?.message || ''

  const chooseServer = (id: string) => {
    setPendingServerId(id === current?.serverId ? undefined : id)
    setDatabaseMenuOpen(true)
  }

  const handleDatabaseMenuOpenChange = (open: boolean) => {
    setDatabaseMenuOpen(open)
    // Closed without choosing a database: back to the open database's server
    if (!open) setPendingServerId(undefined)
  }

  return (
    <div className="flex items-center gap-1">
      <Menu>
        <MenuTrigger render={<Button variant="ghost" size="sm" className={TRIGGER_CLASS} />}>
          <div className="flex flex-col items-start text-left gap-0.5">
            <span className={CAPTION_CLASS}>Server</span>
            <span className="text-sm font-medium whitespace-nowrap">{server?.serverName ?? 'Select server'}</span>
          </div>
          <ChevronDown size={14} className="shrink-0" />
        </MenuTrigger>
        <MenuPopup align="start">
          {servers.map((s) => {
            const { username, host, port } = s.connections[0]
            return (
              <MenuItem
                key={s.serverId}
                onClick={() => chooseServer(s.serverId)}
                className={s.serverId === serverId ? 'bg-muted' : ''}
              >
                <div className="flex flex-col gap-1">
                  <span className="text-sm font-medium">{s.serverName}</span>
                  <span className="text-xs text-muted-foreground">{username}@{host}:{port}</span>
                </div>
              </MenuItem>
            )
          })}
        </MenuPopup>
      </Menu>

      <Menu open={databaseMenuOpen} onOpenChange={handleDatabaseMenuOpenChange}>
        <Tooltip>
          <TooltipTrigger render={<MenuTrigger render={<Button variant="ghost" size="sm" className={TRIGGER_CLASS} />} />}>
            <div className="flex flex-col items-start text-left gap-0.5">
              <span className={CAPTION_CLASS}>Database</span>
              <div className="flex items-center gap-1.5">
                <span className="text-sm font-medium whitespace-nowrap">
                  {pendingServerId ? 'Choose a database' : (current?.database ?? 'Select database')}
                </span>
                {!pendingServerId && isConnectionDown && (
                  <Tooltip>
                    <TooltipTrigger render={<AlertCircle className="text-destructive" size={14} />} />
                    <TooltipPopup>
                      <div className="text-sm">
                        Connection unavailable
                        {healthCheck?.error && (
                          <div className="text-xs text-muted-foreground mt-1">{healthCheck.error}</div>
                        )}
                      </div>
                    </TooltipPopup>
                  </Tooltip>
                )}
              </div>
            </div>
            <ChevronDown size={14} className="shrink-0" />
          </TooltipTrigger>
          {current && !pendingServerId && (
            <TooltipPopup side="bottom">
              <span className="text-muted-foreground">
                {current.username}@{current.host}:{current.port}/{current.database}
              </span>
            </TooltipPopup>
          )}
        </Tooltip>
        <MenuPopup align="start" className="max-w-96">
          <MenuItem closeOnClick={false} onClick={() => ping(databases)} disabled={isPinging || databases.length === 0}>
            {isPinging ? <Loader2 size={14} className="animate-spin" /> : <Activity size={14} />}
            <span>Ping {server?.serverName}</span>
          </MenuItem>
          <MenuItem closeOnClick={false} onClick={() => refresh.mutate(serverId)} disabled={refresh.isPending || !serverId}>
            {refresh.isPending ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
            <span>Refresh databases</span>
          </MenuItem>
          <MenuSeparator />
          {error && (
            <div role="alert" className="flex gap-2 px-2 py-1.5 text-xs text-destructive">
              <AlertCircle size={14} className="shrink-0 mt-px" />
              <span>{error}</span>
            </div>
          )}
          {isLoading ? (
            <div className="flex items-center gap-2 px-2 py-1.5 text-sm text-muted-foreground">
              <Loader2 size={14} className="animate-spin" />
              Loading databases…
            </div>
          ) : databases.length === 0 ? (
            <div className="px-2 py-1.5 text-sm text-muted-foreground">No databases</div>
          ) : (
            <MenuGroup>
              {error && <MenuGroupLabel>Last known databases</MenuGroupLabel>}
              {databases.map((db) => (
                <MenuItem
                  key={db.id}
                  onClick={() => navigate(`/?connectionId=${db.id}`)}
                  className={db.id === selectedConnectionId ? 'bg-muted' : ''}
                >
                  <span className="text-sm font-medium">{db.database}</span>
                  {pingResults[db.id] && <PingStatus ping={pingResults[db.id]} />}
                </MenuItem>
              ))}
            </MenuGroup>
          )}
        </MenuPopup>
      </Menu>
    </div>
  )
}
