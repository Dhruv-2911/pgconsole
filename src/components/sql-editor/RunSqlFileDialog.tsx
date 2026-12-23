import { useEffect, useState, useSyncExternalStore } from 'react'
import { ConnectError, Code } from '@connectrpc/connect'
import { useQueryClient } from '@tanstack/react-query'
import { AlertCircle, Play } from 'lucide-react'
import { Dialog, DialogPopup, DialogHeader, DialogTitle, DialogDescription, DialogPanel, DialogFooter } from '@/components/ui/dialog'
import { Alert, AlertTitle, AlertDescription, AlertAction } from '@/components/ui/alert'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Button } from '@/components/ui/button'
import { toastManager } from '@/components/ui/toast'
import { invalidateSchemaQueries, runSqlFile, type RunSqlFileMode, type RunSqlFileResult } from '@/hooks/useQuery'
import { formatBytes } from './schema/shared'

// Desktop app only (SPEC-sql-files.md): File → Run SQL File… chose a file in the Open dialog;
// this dialog says what runs where, and how. The backend then runs it while a notice shows the
// progress; Show Errors on the last notice lists each failed statement's line and message.

export interface ChosenSqlFile {
  token: string
  fileName: string
  size: number
}

interface RunErrors {
  title: string
  description: string
  errors: RunSqlFileResult['errors']
}

// The list Show Errors opens, from a notice outside React; RunErrorsDialog shows it.
let shownErrors: RunErrors | null = null
const errorListeners = new Set<() => void>()
function showErrors(errors: RunErrors | null) {
  shownErrors = errors
  errorListeners.forEach((listener) => listener())
}
function subscribeToErrors(listener: () => void) {
  errorListeners.add(listener)
  return () => {
    errorListeners.delete(listener)
  }
}

// The notice of the last run that failed, while it shows. Notices sit above dialogs, where this
// one could cover the next Run dialog's Run button, so that dialog closes it and shows its
// message instead (as ImportFileDialog does).
let failedRun: { toastId: string; title: string; description: string; errors?: RunErrors } | undefined

const MODES = [
  { value: 'transaction', label: 'One transaction', description: 'all of it, or nothing' },
  { value: 'statements', label: 'Each statement on its own', description: 'what ran stays' },
] as const
const ON_ERROR = [
  { value: 'stop', label: 'Stop at the first error' },
  { value: 'continue', label: 'Continue past errors' },
] as const

export function RunSqlFileDialog({ connectionId, database, searchPath, file, onClose }: {
  connectionId: string
  database: string
  searchPath: string  // the editor's: the selected schema, then public
  file: ChosenSqlFile
  onClose: () => void
}) {
  const queryClient = useQueryClient()
  const [earlierFailure] = useState(() => failedRun)
  useEffect(() => {
    if (earlierFailure) toastManager.close(earlierFailure.toastId)
  }, [earlierFailure])
  const [mode, setMode] = useState<RunSqlFileMode>('transaction')
  const [onError, setOnError] = useState<'stop' | 'continue'>('stop')

  const handleRun = () => {
    onClose()
    void runFile({
      request: { connectionId, fileToken: file.token, mode, continueOnError: mode === 'statements' && onError === 'continue', searchPath },
      fileName: file.fileName,
      size: file.size,
      database,
      onRan: () => invalidateSchemaQueries(queryClient, connectionId),
    })
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="max-w-md">
        <form
          className="contents"
          onSubmit={(e) => {
            e.preventDefault()
            handleRun()
          }}
        >
          <DialogHeader>
            <DialogTitle>Run SQL File</DialogTitle>
            <DialogDescription>Runs each statement of the file in order, as you could run it in the editor.</DialogDescription>
          </DialogHeader>
          <DialogPanel className="space-y-4">
            {earlierFailure && (
              <Alert variant="error">
                <AlertCircle />
                <AlertTitle>{earlierFailure.title}</AlertTitle>
                <AlertDescription>{earlierFailure.description}</AlertDescription>
                {earlierFailure.errors && (
                  <AlertAction>
                    <Button type="button" variant="outline" size="xs" onClick={() => showErrors(earlierFailure.errors!)}>
                      Show Errors
                    </Button>
                  </AlertAction>
                )}
              </Alert>
            )}
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
              <dt className="text-muted-foreground">File</dt>
              <dd className="truncate">
                {file.fileName} <span className="text-muted-foreground">({formatBytes(file.size)})</span>
              </dd>
              <dt className="text-muted-foreground">Database</dt>
              <dd className="truncate">{database}</dd>
              {searchPath && (
                <>
                  <dt className="text-muted-foreground">Search path</dt>
                  <dd className="truncate">{searchPath}</dd>
                </>
              )}
            </dl>
            <RadioGroup value={mode} onValueChange={(value) => setMode(value as RunSqlFileMode)} aria-label="How to run it" className="gap-1.5">
              {MODES.map((m) => (
                <label key={m.value} className="flex cursor-pointer items-center gap-2 text-sm">
                  <RadioGroupItem value={m.value} aria-label={m.label} />
                  <span className="font-medium">{m.label}</span>
                  <span className="text-muted-foreground">{m.description}</span>
                </label>
              ))}
            </RadioGroup>
            <RadioGroup
              value={onError}
              onValueChange={(value) => setOnError(value as 'stop' | 'continue')}
              aria-label="On an error"
              disabled={mode !== 'statements'}
              className="ml-6 gap-1.5"
            >
              {ON_ERROR.map((o) => (
                <label key={o.value} className={`flex items-center gap-2 text-sm ${mode === 'statements' ? 'cursor-pointer' : 'text-muted-foreground'}`}>
                  <RadioGroupItem value={o.value} aria-label={o.label} />
                  {o.label}
                </label>
              ))}
            </RadioGroup>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit">
              <Play />
              Run
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  )
}

// Show Errors: each failed statement's line and message.
export function RunErrorsDialog() {
  const errors = useSyncExternalStore(subscribeToErrors, () => shownErrors)
  if (!errors) return null
  return (
    <Dialog open onOpenChange={(open) => !open && showErrors(null)}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{errors.title}</DialogTitle>
          <DialogDescription>{errors.description}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <ul className="space-y-2">
            {errors.errors.map((error, i) => (
              <li key={i} className="whitespace-pre-wrap break-words rounded-md border px-3 py-2 font-mono text-xs">
                {error.message}
              </li>
            ))}
          </ul>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={() => showErrors(null)}>
            Close
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  )
}

const count = (n: number) => n.toLocaleString('en-US')
const statementsText = (n: number) => `${count(n)} statement${n === 1 ? '' : 's'}`

// The SETs a run skipped, of settings the server doesn't have (pg_dump 17+ writes SET
// transaction_timeout even for an older server): each setting once, with its first line.
function skippedText(skipped: RunSqlFileResult['skipped']): string {
  const settings = new Map<string, { line: number; more: number }>()
  for (const { line, setting } of skipped) {
    const seen = settings.get(setting)
    if (seen) seen.more++
    else settings.set(setting, { line, more: 0 })
  }
  const named = [...settings].map(([setting, { line, more }]) => `${setting} (line ${count(line)}${more ? ` and ${count(more)} more` : ''})`)
  return named.length === 1
    ? `Skipped SET ${named[0]}: this server doesn't have that setting.`
    : `Skipped ${count(named.length)} settings this server doesn't have: ${named.join(', ')}.`
}

// One notice, updated in place: progress with Cancel, then the result. A failure stays until
// it is dismissed, or until the next Run dialog takes it (see failedRun).
async function runFile({ request, fileName, size, database, onRan }: {
  request: Parameters<typeof runSqlFile>[0]
  fileName: string
  size: number
  database: string
  onRan: () => void
}) {
  const controller = new AbortController()
  const running = `Running ${fileName} on ${database}`
  const inOneTransaction = request.mode === 'transaction'
  const toastId = toastManager.add({
    type: 'loading',
    title: running,
    description: inOneTransaction ? 'In one transaction' : 'Each statement on its own',
    timeout: 0,
    actionProps: { children: 'Cancel', onClick: () => controller.abort() },
  })
  const fail = (failure: Omit<NonNullable<typeof failedRun>, 'toastId'>, type: 'error' | 'warning') => {
    const entry = { toastId, ...failure }
    failedRun = entry
    toastManager.update(toastId, {
      type,
      title: failure.title,
      description: failure.description,
      timeout: 0,
      actionProps: failure.errors ? { children: 'Show Errors', onClick: () => showErrors(failure.errors!) } : undefined,
      onClose: () => {
        if (failedRun === entry) failedRun = undefined
      },
    })
  }
  try {
    const result = await runSqlFile(request, {
      signal: controller.signal,
      onProgress: (progress) => {
        const percent = size > 0 ? `, ${Math.min(100, Math.floor((progress.bytesRead / size) * 100))}%` : ''
        toastManager.update(toastId, { title: `${running}: ${statementsText(progress.statements)}${percent}` })
      },
    })
    const ranText = `Ran ${statementsText(result.statements)} on ${database}`
    const skipped = result.skipped.length > 0 ? skippedText(result.skipped) : ''
    const withSkipped = (text: string) => (skipped ? `${text}${text.endsWith('.') ? '' : '.'} ${skipped}` : text)
    if (result.failed === 0) {
      toastManager.update(toastId, { type: 'success', title: ranText, description: withSkipped(`From ${fileName}`), timeout: 15_000, actionProps: undefined })
      return
    }
    const first = result.errors[0]?.message ?? ''
    const listed = result.errors.length < result.failed ? `; the first ${count(result.errors.length)} are listed` : ''
    if (inOneTransaction) {
      fail({
        title: `Couldn't run ${fileName} on ${database}`,
        description: withSkipped(`Nothing was changed. ${first}`),
        errors: { title: `Errors in ${fileName}`, description: `It ran in one transaction on ${database}, and nothing was changed.`, errors: result.errors },
      }, 'error')
    } else {
      fail({
        title: `${ranText}; ${count(result.failed)} failed`,
        description: withSkipped(first),
        errors: { title: `Errors in ${fileName}`, description: `${statementsText(result.failed)} failed on ${database}${listed}.`, errors: result.errors },
      }, result.outcome === 'failed' ? 'error' : 'warning')
    }
  } catch (err) {
    const cancelled = controller.signal.aborted || ConnectError.from(err).code === Code.Canceled
    if (cancelled) {
      toastManager.update(toastId, {
        type: 'info',
        title: `Run of ${fileName} cancelled`,
        description: inOneTransaction ? 'Nothing was changed' : 'What ran before Cancel stays',
        timeout: 5_000,
        actionProps: undefined,
      })
      return
    }
    const message = ConnectError.from(err).rawMessage
    fail({ title: `Couldn't run ${fileName} on ${database}`, description: inOneTransaction ? `${message} Nothing was changed.` : message }, 'error')
  } finally {
    onRan()
  }
}
