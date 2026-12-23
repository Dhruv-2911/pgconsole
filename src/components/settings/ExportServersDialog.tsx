import { useState } from 'react'
import { ConnectError } from '@connectrpc/connect'
import { Download, Loader2 } from 'lucide-react'
import { Dialog, DialogPopup, DialogHeader, DialogTitle, DialogDescription, DialogPanel, DialogFooter } from '@/components/ui/dialog'
import { Checkbox } from '@/components/ui/checkbox'
import { Switch } from '@/components/ui/switch'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Button } from '@/components/ui/button'
import { useExportServers } from '@/hooks/useSettings'
import { downloadText } from '@/lib/export-csv'
import type { Server } from '@/gen/settings_pb'

const MIN_PASSPHRASE = 8

export function ExportServersDialog({ servers, onClose }: { servers: Server[]; onClose: () => void }) {
  const exportServers = useExportServers()
  const [chosen, setChosen] = useState(() => new Set(servers.map((s) => s.id)))
  const [includePasswords, setIncludePasswords] = useState(false)
  const [passphrase, setPassphrase] = useState('')
  const [confirm, setConfirm] = useState('')
  const [checked, setChecked] = useState(false)  // show the passphrase problems only after a try
  const [error, setError] = useState('')
  const [leftOut, setLeftOut] = useState<string[]>()

  const passphraseError = !includePasswords
    ? ''
    : passphrase.length < MIN_PASSPHRASE
      ? `At least ${MIN_PASSPHRASE} characters`
      : passphrase !== confirm ? "The passphrases don't match" : ''

  const toggle = (id: string, on: boolean) =>
    setChosen((current) => {
      const next = new Set(current)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })

  const handleExport = async () => {
    setChecked(true)
    setError('')
    if (passphraseError || chosen.size === 0) return
    try {
      const res = await exportServers.mutateAsync({
        serverIds: servers.filter((s) => chosen.has(s.id)).map((s) => s.id),
        passphrase: includePasswords ? passphrase : undefined,
      })
      downloadText(res.content, res.filename, 'application/json')
      // The save dialog (or the browser's download) is the confirmation; this page can't
      // tell whether the file was saved.
      if (res.passwordsLeftOut.length > 0) setLeftOut(res.passwordsLeftOut)
      else onClose()
    } catch (err) {
      setError(ConnectError.from(err).rawMessage)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !exportServers.isPending && onClose()}>
      <DialogPopup className="max-w-lg">
        <form
          className="contents"
          onSubmit={(e) => {
            e.preventDefault()
            handleExport()
          }}
        >
          <DialogHeader>
            <DialogTitle>Export servers</DialogTitle>
            <DialogDescription>
              Saves the chosen servers to a file you can import on another computer. Passwords stay out of it unless you
              include them.
            </DialogDescription>
          </DialogHeader>
          {leftOut ? (
            <DialogPanel className="space-y-2 text-sm">
              <p>The file leaves out the password for {leftOut.join(', ')}.</p>
              <p className="text-muted-foreground">
                This computer can't read {leftOut.length === 1 ? 'that saved password' : 'those saved passwords'}. Enter{' '}
                {leftOut.length === 1 ? 'it' : 'them'} again after importing.
              </p>
            </DialogPanel>
          ) : (
            <DialogPanel className="space-y-4">
              <div className="max-h-60 space-y-2 overflow-y-auto">
                {servers.map((server) => (
                  <label key={server.id} className="flex cursor-pointer items-center gap-2 text-sm">
                    <Checkbox checked={chosen.has(server.id)} onCheckedChange={(on) => toggle(server.id, on)} />
                    <span className="font-medium">{server.name}</span>
                    <span className="truncate text-muted-foreground">
                      {server.username}@{server.host}:{server.port}
                    </span>
                  </label>
                ))}
              </div>
              {checked && chosen.size === 0 && <p className="text-xs text-destructive">Choose at least one server</p>}

              <label className="flex cursor-pointer items-center gap-2 text-sm font-medium">
                <Switch checked={includePasswords} onCheckedChange={setIncludePasswords} />
                Include passwords
              </label>
              {includePasswords && (
                <div className="space-y-3">
                  <p className="text-xs text-muted-foreground">
                    The passwords are encrypted with this passphrase. It can't be recovered if you lose it; without it, the
                    file imports without passwords.
                  </p>
                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1.5">
                      <Label htmlFor="export-passphrase">Passphrase</Label>
                      <Input
                        id="export-passphrase"
                        type="password"
                        autoComplete="new-password"
                        autoFocus
                        value={passphrase}
                        aria-invalid={checked && passphrase.length < MIN_PASSPHRASE ? true : undefined}
                        onChange={(e) => setPassphrase(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="export-passphrase-confirm">Confirm passphrase</Label>
                      <Input
                        id="export-passphrase-confirm"
                        type="password"
                        autoComplete="new-password"
                        value={confirm}
                        aria-invalid={checked && passphraseError !== '' && passphrase.length >= MIN_PASSPHRASE ? true : undefined}
                        onChange={(e) => setConfirm(e.target.value)}
                      />
                    </div>
                  </div>
                  {checked && passphraseError && <p className="text-xs text-destructive">{passphraseError}</p>}
                </div>
              )}
              {error && <p className="text-sm text-destructive">{error}</p>}
            </DialogPanel>
          )}
          <DialogFooter>
            {leftOut ? (
              <Button type="button" onClick={onClose}>Done</Button>
            ) : (
              <>
                <Button type="button" variant="outline" onClick={onClose} disabled={exportServers.isPending}>
                  Cancel
                </Button>
                <Button type="submit" disabled={exportServers.isPending}>
                  {exportServers.isPending ? <Loader2 className="animate-spin" /> : <Download />}
                  Export
                </Button>
              </>
            )}
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  )
}
