import { useEffect, useState } from 'react'
import { ConnectError, Code } from '@connectrpc/connect'
import { AlertCircle, Download } from 'lucide-react'
import { Dialog, DialogPopup, DialogHeader, DialogTitle, DialogDescription, DialogPanel, DialogFooter } from '@/components/ui/dialog'
import { Alert, AlertTitle, AlertDescription } from '@/components/ui/alert'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Checkbox } from '@/components/ui/checkbox'
import { Button } from '@/components/ui/button'
import { toastManager } from '@/components/ui/toast'
import { dumpToFile, useConnections } from '@/hooks/useQuery'
import { formatBytes } from './schema/shared'

// Desktop app only (SPEC-sql-files.md): pg_dump writes the database, one of its schemas or a
// table as SQL to a file chosen in the Save dialog, while a notice shows what it's dumping.

// From the File menu: the database or its selected schema. From a table's context menu: that table.
export type DumpSource = { kind: 'menu'; schema: string | null } | { kind: 'table'; schema: string; table: string }

type Content = Parameters<typeof dumpToFile>[0]['content']
type Scope = Parameters<typeof dumpToFile>[0]['scope']

const CONTENTS: { value: Content; label: string }[] = [
  { value: 'structure_and_data', label: 'Structure and Data' },
  { value: 'structure', label: 'Structure Only' },
  { value: 'data', label: 'Data Only' },
]

// The notice of the last dump that failed, while it shows. The next Dump dialog closes it and
// shows its message instead, so it never covers that dialog's buttons (as ImportFileDialog does).
let failedDump: { toastId: string; title: string; description: string } | undefined

// <database|schema|schema_table>_<yyyy-mm-dd>.sql, in local time.
function dumpFileName(name: string, date = new Date()): string {
  const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  // eslint-disable-next-line no-control-regex -- control characters can't be in a file name either
  return `${`${name}_${day}`.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')}.sql`
}

export function DumpSqlFileDialog({ connectionId, source, onClose }: { connectionId: string; source: DumpSource; onClose: () => void }) {
  const [earlierFailure] = useState(() => failedDump)
  useEffect(() => {
    if (earlierFailure) toastManager.close(earlierFailure.toastId)
  }, [earlierFailure])
  const database = useConnections().data?.find((c) => c.id === connectionId)?.database ?? ''
  const [menuScope, setMenuScope] = useState<'database' | 'schema'>('database')
  const [content, setContent] = useState<Content>('structure_and_data')
  const [ownersAndPrivileges, setOwnersAndPrivileges] = useState(false)
  const [clean, setClean] = useState(false)
  const [inserts, setInserts] = useState(false)
  const [choosing, setChoosing] = useState(false)
  const [error, setError] = useState('')

  const scope: Scope = source.kind === 'table' ? 'table' : source.schema ? menuScope : 'database'
  const schema = source.schema ?? ''
  const table = source.kind === 'table' ? source.table : ''
  const label = scope === 'table' ? `${schema}.${table}` : scope === 'schema' ? schema : database
  // pg_dump drops nothing before data only, and writes no rows for structure only.
  const canClean = content !== 'data'
  const canInsert = content !== 'structure'

  const handleDump = async () => {
    setError('')
    setChoosing(true)
    try {
      const fileName = dumpFileName(scope === 'table' ? `${schema}_${table}` : label)
      const chosen = await window.pgconsoleDesktop!.chooseExportFile({ defaultName: fileName, format: 'sql' })
      if (!chosen) return  // the Save dialog was closed
      onClose()
      void runDump({
        request: {
          connectionId,
          fileToken: chosen.token,
          scope,
          schema: scope === 'database' ? '' : schema,
          table,
          content,
          ownersAndPrivileges,
          clean: canClean && clean,
          inserts: canInsert && inserts,
        },
        label,
        token: chosen.token,
        fileName: chosen.fileName,
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setChoosing(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !choosing && onClose()}>
      <DialogPopup className="max-w-md">
        <form
          className="contents"
          onSubmit={(e) => {
            e.preventDefault()
            handleDump()
          }}
        >
          <DialogHeader>
            <DialogTitle>{source.kind === 'table' ? `Dump ${label}` : 'Dump SQL File'}</DialogTitle>
            <DialogDescription>pg_dump writes it as SQL to a file on this computer, which Run SQL File can run again.</DialogDescription>
          </DialogHeader>
          <DialogPanel className="space-y-4">
            {earlierFailure && (
              <Alert variant="error">
                <AlertCircle />
                <AlertTitle>{earlierFailure.title}</AlertTitle>
                <AlertDescription className="whitespace-pre-line">{earlierFailure.description}</AlertDescription>
              </Alert>
            )}
            {source.kind === 'menu' && (
              <RadioGroup value={scope} onValueChange={(value) => setMenuScope(value as 'database' | 'schema')} aria-label="What to dump" className="gap-1.5">
                <label className="flex cursor-pointer items-center gap-2 text-sm">
                  <RadioGroupItem value="database" aria-label={`The database ${database}`} />
                  <span className="text-muted-foreground">Database</span>
                  <span className="truncate font-medium">{database}</span>
                </label>
                {source.schema && (
                  <label className="flex cursor-pointer items-center gap-2 text-sm">
                    <RadioGroupItem value="schema" aria-label={`The schema ${source.schema}`} />
                    <span className="text-muted-foreground">Schema</span>
                    <span className="truncate font-medium">{source.schema}</span>
                  </label>
                )}
              </RadioGroup>
            )}
            <RadioGroup value={content} onValueChange={(value) => setContent(value as Content)} aria-label="Content" className="gap-1.5">
              {CONTENTS.map((c) => (
                <label key={c.value} className="flex cursor-pointer items-center gap-2 text-sm">
                  <RadioGroupItem value={c.value} aria-label={c.label} />
                  {c.label}
                </label>
              ))}
            </RadioGroup>
            <div className="flex flex-col gap-1.5">
              <label className="flex cursor-pointer items-center gap-2 text-sm">
                <Checkbox checked={ownersAndPrivileges} onCheckedChange={(on) => setOwnersAndPrivileges(on === true)} aria-label="Owners and privileges" />
                Owners and privileges
                <span className="text-muted-foreground">OWNER TO and GRANT</span>
              </label>
              <label className={`flex items-center gap-2 text-sm ${canClean ? 'cursor-pointer' : 'text-muted-foreground'}`}>
                <Checkbox checked={canClean && clean} onCheckedChange={(on) => setClean(on === true)} disabled={!canClean} aria-label="Clean" />
                Clean
                <span className="text-muted-foreground">DROP … IF EXISTS before each CREATE</span>
              </label>
              <label className={`flex items-center gap-2 text-sm ${canInsert ? 'cursor-pointer' : 'text-muted-foreground'}`}>
                <Checkbox checked={canInsert && inserts} onCheckedChange={(on) => setInserts(on === true)} disabled={!canInsert} aria-label="Inserts" />
                Inserts
                <span className="text-muted-foreground">INSERT statements instead of COPY</span>
              </label>
            </div>
            {error && <p className="text-sm text-destructive">{error}</p>}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={choosing}>
              Cancel
            </Button>
            <Button type="submit" disabled={choosing}>
              <Download />
              Dump…
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  )
}

// One notice, updated in place: what pg_dump is dumping, with Cancel, then the file. A failure
// stays until it is dismissed, or until the next Dump dialog takes it (see failedDump).
async function runDump({ request, label, token, fileName }: {
  request: Parameters<typeof dumpToFile>[0]
  label: string
  token: string
  fileName: string
}) {
  const controller = new AbortController()
  const toastId = toastManager.add({
    type: 'loading',
    title: `Dumping ${label}`,
    description: `To ${fileName}`,
    timeout: 0,
    actionProps: { children: 'Cancel', onClick: () => controller.abort() },
  })
  try {
    const result = await dumpToFile(request, {
      signal: controller.signal,
      onProgress: (current) => toastManager.update(toastId, { title: `Dumping ${current}` }),
    })
    toastManager.update(toastId, {
      type: 'success',
      title: `Dumped ${label} to ${result.fileName} (${formatBytes(result.size)})`,
      description: undefined,
      timeout: 15_000,
      actionProps: { children: 'Show in Folder', onClick: () => void window.pgconsoleDesktop?.showInFolder(token) },
    })
  } catch (err) {
    const cancelled = controller.signal.aborted || ConnectError.from(err).code === Code.Canceled
    if (cancelled) {
      toastManager.update(toastId, { type: 'info', title: `Dump of ${label} cancelled`, description: `${fileName} was not written`, timeout: 5_000, actionProps: undefined })
      return
    }
    const failure = { toastId, title: `Couldn't dump ${label}`, description: ConnectError.from(err).rawMessage }
    failedDump = failure
    toastManager.update(toastId, {
      type: 'error',
      title: failure.title,
      description: <span className="whitespace-pre-line">{failure.description}</span>,
      timeout: 0,
      actionProps: undefined,
      onClose: () => {
        if (failedDump === failure) failedDump = undefined
      },
    })
  }
}
