import { useState } from 'react'
import { Download, FileUp, Loader2, Pencil, Plus, RefreshCw, Trash2, Upload } from 'lucide-react'
import { Table, TableHeader, TableBody, TableHead, TableRow, TableCell } from '@/components/ui/table'
import {
  AlertDialog,
  AlertDialogPopup,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogClose,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { toastManager } from '@/components/ui/toast'
import { useDeleteServer, useRefreshServerDatabases, useServers } from '@/hooks/useSettings'
import type { Server } from '@/gen/settings_pb'
import { ExportServersDialog } from './ExportServersDialog'
import { ImportServersDialog } from './ImportServersDialog'
import { ImportTomlDialog } from './ImportTomlDialog'
import { ServerDialog } from './ServerDialog'

function timeAgo(iso: string): string {
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  return hours < 24 ? `${hours} h ago` : new Date(iso).toLocaleString()
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

function DiscoveryStatus({ server }: { server: Server }) {
  if (server.lastError) {
    return <span className="text-destructive" title={server.lastError}>{server.lastError}</span>
  }
  if (server.lastRefreshedAt) {
    return <span className="text-muted-foreground">Refreshed {timeAgo(server.lastRefreshedAt)}</span>
  }
  return <span className="text-muted-foreground">Not refreshed since launch</span>
}

// `null` means closed; `undefined` server means adding a new one.
type DialogState = { server?: Server } | null

export function ServersSection() {
  const { data: servers, isLoading, error } = useServers()
  const refresh = useRefreshServerDatabases()
  const deleteServer = useDeleteServer()
  const [dialog, setDialog] = useState<DialogState>(null)
  const [deleting, setDeleting] = useState<Server | null>(null)
  const [importing, setImporting] = useState(false)
  const [transfer, setTransfer] = useState<'export' | 'import' | null>(null)
  const sortedServers = [...(servers ?? [])].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))

  const handleDelete = async () => {
    if (!deleting) return
    try {
      await deleteServer.mutateAsync(deleting.id)
      setDeleting(null)
    } catch (err) {
      toastManager.add({ type: 'error', title: `Couldn't delete ${deleting.name}`, description: err instanceof Error ? err.message : String(err) })
    }
  }

  return (
    <section className="space-y-4">
      <div className="flex items-end justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold">Servers</h2>
          <p className="text-sm text-muted-foreground">
            Each server's databases appear in the connection picker. Only databases this login can connect to are listed.
          </p>
        </div>
        <div className="flex shrink-0 gap-2">
          <Button variant="outline" onClick={() => setImporting(true)}>
            <FileUp />
            Import pgconsole.toml
          </Button>
          <Button variant="outline" onClick={() => setTransfer('import')}>
            <Upload />
            Import
          </Button>
          {servers?.length ? (
            <Button variant="outline" onClick={() => setTransfer('export')}>
              <Download />
              Export
            </Button>
          ) : null}
          <Button onClick={() => setDialog({})}>
            <Plus />
            Add server
          </Button>
        </div>
      </div>

      {isLoading ? (
        <p className="text-sm text-muted-foreground">Loading...</p>
      ) : error ? (
        <p className="text-sm text-destructive">Couldn't load servers: {error.message}</p>
      ) : !servers?.length ? (
        <p className="text-sm text-muted-foreground">No servers yet.</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Host</TableHead>
              <TableHead>User</TableHead>
              <TableHead>Databases</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {sortedServers.map((server) => {
              const refreshing = refresh.isPending && refresh.variables === server.id
              return (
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
                  <TableCell>
                    <div className="flex justify-end gap-1">
                      <Button variant="ghost" size="sm" onClick={() => setDialog({ server })}>
                        <Pencil />
                        Edit
                      </Button>
                      <Button variant="ghost" size="sm" disabled={refreshing} onClick={() => refresh.mutate(server.id)}>
                        {refreshing ? <Loader2 className="animate-spin" /> : <RefreshCw />}
                        Refresh databases
                      </Button>
                      <Button variant="ghost" size="sm" onClick={() => setDeleting(server)}>
                        <Trash2 />
                        Delete
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      )}

      {dialog && <ServerDialog server={dialog.server} onClose={() => setDialog(null)} />}
      {importing && <ImportTomlDialog onClose={() => setImporting(false)} />}
      {transfer === 'import' && <ImportServersDialog onClose={() => setTransfer(null)} />}
      {transfer === 'export' && <ExportServersDialog servers={sortedServers} onClose={() => setTransfer(null)} />}

      <AlertDialog open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {deleting?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              Its {plural(deleting?.databases.length ?? 0, 'database')} will be removed from the connection picker. Nothing
              changes on the server itself.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
            <Button variant="destructive" onClick={handleDelete} disabled={deleteServer.isPending}>
              {deleteServer.isPending && <Loader2 className="animate-spin" />}
              Delete server
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </section>
  )
}
