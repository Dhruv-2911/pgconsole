import { useRef, useState, type ChangeEvent } from 'react'
import { ConnectError } from '@connectrpc/connect'
import { FileUp, Loader2 } from 'lucide-react'
import { Dialog, DialogPopup, DialogHeader, DialogTitle, DialogDescription, DialogPanel, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { useImportToml } from '@/hooks/useSettings'
import type { ImportTomlResponse } from '@/gen/settings_pb'

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

export function ImportTomlDialog({ onClose }: { onClose: () => void }) {
  const fileInput = useRef<HTMLInputElement>(null)
  const importToml = useImportToml()
  const [report, setReport] = useState<ImportTomlResponse>()
  const [error, setError] = useState('')

  const handleFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''  // picking the same file again still fires change
    if (!file) return
    setError('')
    setReport(undefined)
    try {
      setReport(await importToml.mutateAsync(await file.text()))
    } catch (err) {
      setError(ConnectError.from(err).rawMessage)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !importToml.isPending && onClose()}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>Import from pgconsole.toml</DialogTitle>
          <DialogDescription>
            Connections become servers, grouped by host, port and login. Imported servers refresh their database list the
            first time you open one of their databases.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="space-y-4">
          <input ref={fileInput} type="file" accept=".toml" className="hidden" onChange={handleFile} />
          {report && (
            <div className="space-y-3 text-sm">
              <ul className="space-y-1">
                <li>{plural(report.serversCreated, 'server')} created</li>
                <li>{plural(report.serversMerged, 'existing server')} updated</li>
                <li>{plural(report.databasesAdded, 'database')} added</li>
                <li>{plural(report.aiProvidersImported, 'AI provider')} imported</li>
              </ul>
              {report.skipped.length > 0 && (
                <div>
                  <div className="font-medium">Not imported</div>
                  <ul className="mt-1 space-y-1 text-muted-foreground">
                    {report.skipped.map((s) => (
                      <li key={s.section}>
                        <code>{s.section}</code>: {s.reason}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
          {error && <p className="text-sm text-destructive">{error}</p>}
        </DialogPanel>
        <DialogFooter>
          {report ? (
            <Button onClick={onClose}>Done</Button>
          ) : (
            <Button onClick={() => fileInput.current?.click()} disabled={importToml.isPending}>
              {importToml.isPending ? <Loader2 className="animate-spin" /> : <FileUp />}
              Choose file
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  )
}
