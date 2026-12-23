import { useRef, useState, type ChangeEvent } from 'react'
import { ConnectError } from '@connectrpc/connect'
import { Loader2, Upload } from 'lucide-react'
import { Dialog, DialogPopup, DialogHeader, DialogTitle, DialogDescription, DialogPanel, DialogFooter } from '@/components/ui/dialog'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Button } from '@/components/ui/button'
import { useImportServers } from '@/hooks/useSettings'
import type { ImportServersResponse } from '@/gen/settings_pb'

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

// Choose a file → what it would add (a dry run) → the passphrase, if it has passwords → the summary.
export function ImportServersDialog({ onClose }: { onClose: () => void }) {
  const fileInput = useRef<HTMLInputElement>(null)
  const importServers = useImportServers()
  const [content, setContent] = useState('')
  const [preview, setPreview] = useState<ImportServersResponse>()
  const [passphrase, setPassphrase] = useState('')
  const [result, setResult] = useState<ImportServersResponse>()
  const [error, setError] = useState('')

  const newCount = preview?.servers.filter((s) => !s.alreadySaved).length ?? 0

  const handleFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''  // picking the same file again still fires change
    if (!file) return
    setError('')
    setPreview(undefined)
    setPassphrase('')
    try {
      const text = await file.text()
      setPreview(await importServers.mutateAsync({ content: text, dryRun: true }))
      setContent(text)
    } catch (err) {
      setError(ConnectError.from(err).rawMessage)
    }
  }

  const handleImport = async (withPasswords: boolean) => {
    setError('')
    try {
      setResult(await importServers.mutateAsync({ content, passphrase: withPasswords ? passphrase : undefined }))
    } catch (err) {
      setError(ConnectError.from(err).rawMessage)
    }
  }

  const askPassphrase = preview?.hasPasswords && newCount > 0

  return (
    <Dialog open onOpenChange={(open) => !open && !importServers.isPending && onClose()}>
      <DialogPopup className="max-w-lg">
        <form
          className="contents"
          onSubmit={(e) => {
            e.preventDefault()
            if (preview && newCount > 0 && !result && (!askPassphrase || passphrase)) handleImport(Boolean(askPassphrase))
          }}
        >
          <DialogHeader>
            <DialogTitle>Import servers</DialogTitle>
            <DialogDescription>
              Adds the servers from a pgconsole servers file. Servers you already have (same host, port and username) are
              left as they are.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="space-y-4">
            <input ref={fileInput} type="file" accept=".json,application/json" className="hidden" onChange={handleFile} />
            {result ? (
              <ul className="space-y-1 text-sm">
                <li>{plural(result.serversAdded, 'server')} added</li>
                {result.serversSkipped > 0 && (
                  <li>
                    {plural(result.serversSkipped, 'server')} already saved, left as {result.serversSkipped === 1 ? 'it is' : 'they are'}
                  </li>
                )}
                {result.hasPasswords && <li>{plural(result.passwordsImported, 'password')} imported</li>}
              </ul>
            ) : preview ? (
              <>
                <ul className="max-h-60 space-y-1.5 overflow-y-auto text-sm">
                  {preview.servers.map((server, i) => (
                    <li key={i} className="flex items-center gap-2">
                      <span className="font-medium">{server.name}</span>
                      <span className="truncate text-muted-foreground">
                        {server.username}@{server.host}:{server.port}
                      </span>
                      {server.alreadySaved && <Badge variant="outline">Already saved</Badge>}
                    </li>
                  ))}
                </ul>
                <p className="text-sm text-muted-foreground">
                  {newCount > 0 ? `${plural(newCount, 'new server')} will be added.` : 'You already have every server in this file.'}
                </p>
                {askPassphrase && (
                  <div className="space-y-1.5">
                    <Label htmlFor="import-passphrase">Passphrase</Label>
                    <Input
                      id="import-passphrase"
                      type="password"
                      autoComplete="off"
                      autoFocus
                      value={passphrase}
                      onChange={(e) => setPassphrase(e.target.value)}
                    />
                    <p className="text-xs text-muted-foreground">
                      The file has encrypted passwords. Enter the passphrase it was exported with, or import the servers
                      without their passwords.
                    </p>
                  </div>
                )}
              </>
            ) : null}
            {error && <p className="text-sm text-destructive">{error}</p>}
          </DialogPanel>
          <DialogFooter>
            {result || (preview && newCount === 0) ? (
              <Button type="button" onClick={onClose}>Done</Button>
            ) : preview ? (
              <>
                {askPassphrase && (
                  <Button type="button" variant="outline" disabled={importServers.isPending} onClick={() => handleImport(false)}>
                    Import without passwords
                  </Button>
                )}
                <Button type="submit" disabled={importServers.isPending || (askPassphrase && !passphrase)}>
                  {importServers.isPending && <Loader2 className="animate-spin" />}
                  Import
                </Button>
              </>
            ) : (
              <Button type="button" onClick={() => fileInput.current?.click()} disabled={importServers.isPending}>
                {importServers.isPending ? <Loader2 className="animate-spin" /> : <Upload />}
                Choose file
              </Button>
            )}
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  )
}
