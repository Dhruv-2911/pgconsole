import { Table, TableHeader, TableBody, TableHead, TableRow, TableCell } from '@/components/ui/table'
import { useServers } from '@/hooks/useSettings'
import type { Server } from '@/gen/settings_pb'

function timeAgo(iso: string): string {
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  return hours < 24 ? `${hours} h ago` : new Date(iso).toLocaleString()
}

function DiscoveryStatus({ server }: { server: Server }) {
  if (server.lastError) {
    return <span className="text-red-600" title={server.lastError}>{server.lastError}</span>
  }
  if (server.lastRefreshedAt) {
    return <span className="text-gray-600">Refreshed {timeAgo(server.lastRefreshedAt)}</span>
  }
  return <span className="text-gray-400">Not refreshed since launch</span>
}

export function ServersSection() {
  const { data: servers, isLoading, error } = useServers()

  return (
    <section className="space-y-4">
      <div>
        <h2 className="text-xl font-semibold">Servers</h2>
        <p className="text-sm text-gray-600">
          Each server's databases appear in the connection picker. Only databases this login can connect to are listed.
        </p>
      </div>

      {isLoading ? (
        <p className="text-sm text-gray-500">Loading...</p>
      ) : error ? (
        <p className="text-sm text-red-600">Couldn't load servers: {error.message}</p>
      ) : !servers?.length ? (
        <p className="text-sm text-gray-500">No servers yet.</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Host</TableHead>
              <TableHead>User</TableHead>
              <TableHead>Databases</TableHead>
              <TableHead>Status</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {[...servers].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })).map((server) => (
              <TableRow key={server.id}>
                <TableCell>
                  <div className="flex items-center gap-2">
                    {server.color && (
                      <span className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: server.color }} />
                    )}
                    <span className="font-medium">{server.name}</span>
                  </div>
                </TableCell>
                <TableCell>{server.host}:{server.port}</TableCell>
                <TableCell>{server.username}</TableCell>
                <TableCell>{server.databases.length}</TableCell>
                <TableCell className="max-w-md truncate">
                  <DiscoveryStatus server={server} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </section>
  )
}
