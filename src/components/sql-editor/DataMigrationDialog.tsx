import { useEffect, useState } from 'react'
import { AlertCircle, ArrowLeftRight, ArrowRight } from 'lucide-react'
import { Dialog, DialogPopup, DialogHeader, DialogTitle, DialogDescription, DialogPanel, DialogFooter } from '@/components/ui/dialog'
import { Alert, AlertTitle, AlertDescription } from '@/components/ui/alert'
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/components/ui/select'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { toastManager } from '@/components/ui/toast'
import { useConnections, useMigrationTables, useSchemas, useServerDatabases } from '@/hooks/useQuery'
import { groupConnectionsByServer } from '@/lib/server-grouping'
import {
  ACTION_LABELS, effectiveAction, existingActions, filterTables, isSameDatabase, schemaCheckState, setSelected, swapSides, tableKey,
  targetSchemaOf, targetSchemaProblem, unsupportedReason, type ExistingAction, type SchemaChoice,
} from '@/lib/migration'
import type { Connection } from '@/gen/connection_pb'

// Data migration (SPEC-data-migration.md): copy tables, with what they need, from one database
// to another, or to another schema of the same one. Step 1 chooses the databases and schemas,
// step 2 the tables and options.

export interface DataMigrationSource {
  connectionId: string
  schema?: string
}

const canRead = (c: Connection) => c.permissions.includes('read') && c.permissions.includes('export')
const canWrite = (c: Connection) => c.permissions.includes('write')
const rowsText = (rows: number | undefined) =>
  rows === undefined ? 'rows not estimated' : `≈ ${Math.round(rows).toLocaleString('en-US')} row${Math.round(rows) === 1 ? '' : 's'}`

// The error notice of the last migration that failed, while it shows. Notices sit above
// dialogs, where it would cover the next dialog's buttons, so that dialog closes it and shows
// its message instead (as the import does).
let failedMigration: { toastId: string; title: string; description: string } | undefined

// Opens over any page; source fills in the open database and schema, if any.
export function DataMigrationDialog({ source, onClose }: { source?: DataMigrationSource; onClose: () => void }) {
  const [earlierFailure] = useState(() => failedMigration)
  useEffect(() => {
    if (earlierFailure) toastManager.close(earlierFailure.toastId)
  }, [earlierFailure])
  const { data: connections = [] } = useConnections()
  const [step, setStep] = useState<1 | 2>(1)
  const [sourceId, setSourceId] = useState(source?.connectionId ?? '')
  const [targetId, setTargetId] = useState('')
  const [schemas, setSchemas] = useState<SchemaChoice[]>(source?.schema ? [{ source: source.schema }] : [])
  const [selected, setSelectedTables] = useState<Set<string>>(new Set())
  const [filter, setFilter] = useState('')
  const [tableActions, setTableActions] = useState<Record<string, ExistingAction>>({})
  const [copyStructure, setCopyStructure] = useState(true)
  const [copyData, setCopyData] = useState(true)
  const [defaultAction, setDefaultAction] = useState<ExistingAction>('skip')
  const [continueOnError, setContinueOnError] = useState(false)

  const sourceConnection = connections.find((c) => c.id === sourceId)
  const targetConnection = connections.find((c) => c.id === targetId)
  const sameDatabase = isSameDatabase(sourceConnection, targetConnection)
  const { data: sourceSchemas = [], isLoading: schemasLoading } = useSchemas(sourceId)
  // A schema chosen earlier (or swapped in) that the source doesn't have is left out
  const chosen = schemas.filter((s) => sourceSchemas.includes(s.source))
  const targetOf = new Map(chosen.map((s) => [s.source, targetSchemaOf(s, sameDatabase)]))
  const schemaProblems = chosen.map((s) => targetSchemaProblem(s.source, targetOf.get(s.source)!, sameDatabase))
  const step1Ready = !!sourceId && !!targetId && chosen.length > 0 && schemaProblems.every((p) => !p)

  const sourceTables = useMigrationTables(step === 2 ? sourceId : '', chosen.map((s) => s.source))
  const targetTables = useMigrationTables(step === 2 ? targetId : '', [...new Set(targetOf.values())])
  const tables = sourceTables.data ?? []
  const shown = filterTables(tables, filter)
  const existing = new Set((targetTables.data ?? []).map((t) => tableKey(t.schema, t.name)))
  const existsInTarget = (schema: string, name: string) => existing.has(tableKey(targetOf.get(schema) ?? schema, name))
  const offered = existingActions(copyStructure, copyData)
  const actionOf = (schema: string, name: string) => effectiveAction(tableActions[tableKey(schema, name)], defaultAction, copyStructure, copyData)
  const chosenTables = tables.filter((t) => selected.has(tableKey(t.schema, t.name)))

  const step2Problem = !copyStructure && !copyData ? 'Choose Structure, Data or both' : chosenTables.length === 0 ? 'Choose at least one table' : ''

  const chooseSource = (id: string) => {
    setSourceId(id)
    setSchemas([])
    setSelectedTables(new Set())
    setTableActions({})
  }
  const toggleSchema = (name: string, on: boolean) =>
    setSchemas((current) => (on ? [...current, { source: name }] : current.filter((s) => s.source !== name)))
  const editTarget = (name: string, target: string) =>
    setSchemas((current) => current.map((s) => (s.source === name ? { ...s, target } : s)))
  const swap = () => {
    // Every choice, including schemas the new source lacks, so swapping back restores them
    const swapped = swapSides({ sourceId, targetId, schemas }, sameDatabase)
    setSourceId(swapped.sourceId)
    setTargetId(swapped.targetId)
    setSchemas(swapped.schemas)
    setSelectedTables(new Set())
    setTableActions({})
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>Data Migration</DialogTitle>
          <DialogDescription>
            {step === 1 ? '1. Source and target' : '2. Tables and options'}
            {' · '}Copies tables, with their keys, indexes and sequences, in one transaction on the target.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="space-y-4">
          {earlierFailure && (
            <Alert variant="error">
              <AlertCircle />
              <AlertTitle>{earlierFailure.title}</AlertTitle>
              <AlertDescription>{earlierFailure.description}</AlertDescription>
            </Alert>
          )}

          {step === 1 && (
            <>
              <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-start gap-3">
                <DatabasePicker side="Source" value={sourceId} onChange={chooseSource} connections={connections} eligible={canRead} />
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  className="mt-6"
                  onClick={swap}
                  disabled={!sourceId || !targetId}
                  aria-label="Swap source and target"
                  title="Swap source and target"
                >
                  <ArrowLeftRight />
                </Button>
                <DatabasePicker side="Target" value={targetId} onChange={setTargetId} connections={connections} eligible={canWrite} />
              </div>

              {sourceId && (
                <section className="space-y-2">
                  <h3 className="text-sm font-medium">Schemas</h3>
                  {schemasLoading ? (
                    <p className="text-sm text-muted-foreground">Loading schemas…</p>
                  ) : sourceSchemas.length === 0 ? (
                    <p className="text-sm text-muted-foreground">The source has no schemas you can read</p>
                  ) : (
                    <div className="max-h-64 space-y-1.5 overflow-auto rounded-md border p-2">
                      {sourceSchemas.map((name) => {
                        const choice = chosen.find((s) => s.source === name)
                        const problem = choice ? schemaProblems[chosen.indexOf(choice)] : ''
                        return (
                          <div key={name} className="space-y-1">
                            <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2">
                              <label className="flex min-w-0 cursor-pointer items-center gap-2 text-sm">
                                <Checkbox checked={!!choice} onCheckedChange={(on) => toggleSchema(name, on === true)} aria-label={`Copy schema ${name}`} />
                                <span className="truncate">{name}</span>
                              </label>
                              <ArrowRight className="size-3.5 text-muted-foreground" aria-hidden />
                              <Input
                                size="sm"
                                value={choice ? targetOf.get(name) : ''}
                                placeholder={name}
                                disabled={!choice}
                                onChange={(e) => editTarget(name, e.target.value)}
                                aria-label={`Target schema for ${name}`}
                                aria-invalid={!!problem || undefined}
                              />
                            </div>
                            {problem && <p className="text-right text-xs text-destructive">{problem}</p>}
                          </div>
                        )
                      })}
                    </div>
                  )}
                </section>
              )}
            </>
          )}

          {step === 2 && (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  type="search"
                  size="sm"
                  className="w-56"
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  placeholder="Filter tables"
                  aria-label="Filter tables"
                />
                <Button type="button" variant="outline" size="sm" onClick={() => setSelectedTables(setSelected(selected, shown, true))}>
                  Select All
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={() => setSelectedTables(setSelected(selected, shown, false))}>
                  Deselect All
                </Button>
                <span className="ml-auto text-xs text-muted-foreground" aria-live="polite">
                  {chosenTables.length} of {tables.filter((t) => !unsupportedReason(t.kind)).length} tables chosen
                </span>
              </div>

              <div className="max-h-80 overflow-auto rounded-md border p-2" role="group" aria-label="Tables">
                {sourceTables.isLoading || targetTables.isLoading ? (
                  <p className="text-sm text-muted-foreground">Loading tables…</p>
                ) : sourceTables.error || targetTables.error ? (
                  <p className="text-sm text-destructive">{(sourceTables.error ?? targetTables.error)!.message}</p>
                ) : shown.length === 0 ? (
                  <p className="text-sm text-muted-foreground">{tables.length === 0 ? 'These schemas have no tables' : 'No table matches the filter'}</p>
                ) : (
                  chosen.map(({ source: schema }) => {
                    const own = shown.filter((t) => t.schema === schema)
                    if (own.length === 0) return null
                    const state = schemaCheckState(own, selected, schema)
                    return (
                      <div key={schema} className="mb-2 last:mb-0">
                        <label className="flex cursor-pointer items-center gap-2 py-1 text-sm font-medium">
                          <Checkbox
                            checked={state === 'checked'}
                            indeterminate={state === 'mixed'}
                            onCheckedChange={() => setSelectedTables(setSelected(selected, own, state !== 'checked'))}
                            aria-label={`All tables in ${schema}`}
                          />
                          <span>{schema}</span>
                          <ArrowRight className="size-3.5 text-muted-foreground" aria-hidden />
                          <span>{targetOf.get(schema)}</span>
                        </label>
                        <div className="ml-2 border-l border-border pl-4">
                          {own.map((t) => {
                            const key = tableKey(t.schema, t.name)
                            const reason = unsupportedReason(t.kind)
                            const exists = existsInTarget(t.schema, t.name)
                            const isChosen = selected.has(key)
                            return (
                              <div key={key} className="grid min-h-8 grid-cols-[minmax(0,1fr)_8rem_7rem_11rem] items-center gap-2 text-sm">
                                <label className={`flex min-w-0 items-center gap-2 ${reason ? 'col-span-4 text-muted-foreground' : 'cursor-pointer'}`}>
                                  <Checkbox
                                    checked={isChosen}
                                    disabled={!!reason}
                                    onCheckedChange={(on) => setSelectedTables(setSelected(selected, [t], on === true))}
                                    aria-label={`Copy ${t.schema}.${t.name}`}
                                  />
                                  <span className="truncate">{t.name}</span>
                                  {reason && <span className="truncate text-xs">{reason}</span>}
                                </label>
                                {!reason && (
                                  <>
                                    <span className="text-right text-xs text-muted-foreground">{rowsText(t.estimatedRows)}</span>
                                    <span>
                                      {exists ? (
                                        <Badge variant="warning" size="sm">exists</Badge>
                                      ) : copyStructure ? (
                                        <Badge variant="success" size="sm">new</Badge>
                                      ) : (
                                        <Badge variant="muted" size="sm">not in the target</Badge>
                                      )}
                                    </span>
                                    {exists && isChosen ? (
                                      <Select
                                        value={actionOf(t.schema, t.name)}
                                        onValueChange={(value) => value && setTableActions((current) => ({ ...current, [key]: value as ExistingAction }))}
                                      >
                                        <SelectTrigger size="sm" className="min-w-0" aria-label={`Action for ${t.schema}.${t.name}`}>
                                          <SelectValue>{ACTION_LABELS[actionOf(t.schema, t.name)]}</SelectValue>
                                        </SelectTrigger>
                                        <SelectContent>
                                          {offered.map((a) => <SelectItem key={a} value={a}>{ACTION_LABELS[a]}</SelectItem>)}
                                        </SelectContent>
                                      </Select>
                                    ) : <span />}
                                  </>
                                )}
                              </div>
                            )
                          })}
                        </div>
                      </div>
                    )
                  })
                )}
              </div>

              <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
                <label className="flex cursor-pointer items-center gap-2 text-sm">
                  <Checkbox checked={copyStructure} onCheckedChange={(on) => setCopyStructure(on === true)} aria-label="Structure" />
                  Structure
                </label>
                <label className="flex cursor-pointer items-center gap-2 text-sm">
                  <Checkbox checked={copyData} onCheckedChange={(on) => setCopyData(on === true)} aria-label="Data" />
                  Data
                </label>
                <div className="flex items-center gap-2">
                  <Label htmlFor="migration-default-action">Existing tables</Label>
                  <Select value={effectiveAction(undefined, defaultAction, copyStructure, copyData)} onValueChange={(value) => value && setDefaultAction(value as ExistingAction)}>
                    <SelectTrigger id="migration-default-action" size="sm" className="w-44">
                      <SelectValue>{ACTION_LABELS[effectiveAction(undefined, defaultAction, copyStructure, copyData)]}</SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {offered.map((a) => <SelectItem key={a} value={a}>{ACTION_LABELS[a]}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
                <label className="flex cursor-pointer items-center gap-2 text-sm">
                  <Checkbox checked={continueOnError} onCheckedChange={(on) => setContinueOnError(on === true)} aria-label="Continue on error" />
                  Continue on error
                </label>
              </div>
              {step2Problem && <p className="text-sm text-muted-foreground">{step2Problem}</p>}
            </>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          {step > 1 && (
            <Button type="button" variant="outline" onClick={() => setStep(1)}>
              Back
            </Button>
          )}
          {step === 1 && (
            <Button type="button" onClick={() => setStep(2)} disabled={!step1Ready}>
              Next
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  )
}

// The same pickers as the header: settings mode, a saved server, then one of its databases;
// TOML mode, the connections. Only those the user may use on this side are listed.
function DatabasePicker({ side, value, onChange, connections, eligible }: {
  side: 'Source' | 'Target'
  value: string
  onChange: (id: string) => void
  connections: Connection[]
  eligible: (c: Connection) => boolean
}) {
  const listed = connections.find((c) => c.id === value)
  const settingsMode = connections.some((c) => c.serverId)
  // A server chosen before one of its databases
  const [pendingServer, setPendingServer] = useState('')
  const serverId = listed?.serverId ?? pendingServer
  const { data: serverData, isLoading } = useServerDatabases(settingsMode ? serverId : '')
  // A database found on the server may not be in the list yet
  const current = listed ?? serverData?.connections.find((c) => c.id === value)
  const id = side.toLowerCase()

  if (!settingsMode) {
    const options = connections.filter(eligible)
    return (
      <div className="flex min-w-0 flex-col gap-1.5">
        <Label htmlFor={`migration-${id}-connection`}>{side}</Label>
        <Select value={value || null} onValueChange={(v) => v && onChange(v as string)}>
          <SelectTrigger id={`migration-${id}-connection`} aria-label={`${side} connection`}>
            <SelectValue>{current?.name ?? 'Choose a connection'}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {options.map((c) => (
              <SelectItem key={c.id} value={c.id}>
                {c.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {current && <span className="truncate text-xs text-muted-foreground">{current.username}@{current.host}:{current.port}/{current.database}</span>}
        {options.length === 0 && <span className="text-xs text-muted-foreground">No connection allows it</span>}
      </div>
    )
  }

  const servers = groupConnectionsByServer(connections).groups
  const server = servers.find((s) => s.serverId === serverId)
  const databases = (serverData?.connections ?? []).filter(eligible)
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <span className="text-sm font-medium">{side}</span>
      <Select
        value={serverId || null}
        onValueChange={(v) => {
          if (!v || v === serverId) return
          setPendingServer(v as string)
          onChange('')
        }}
      >
        <SelectTrigger aria-label={`${side} server`}>
          <SelectValue>{server?.serverName ?? 'Choose a server'}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          {servers.map((s) => <SelectItem key={s.serverId} value={s.serverId}>{s.serverName}</SelectItem>)}
        </SelectContent>
      </Select>
      <Select value={value || null} onValueChange={(v) => v && onChange(v as string)} disabled={!serverId}>
        <SelectTrigger aria-label={`${side} database`}>
          <SelectValue>{current?.database ?? (isLoading ? 'Loading databases…' : 'Choose a database')}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          {databases.map((c) => <SelectItem key={c.id} value={c.id}>{c.database}</SelectItem>)}
        </SelectContent>
      </Select>
      {serverData?.error && <span className="text-xs text-destructive">{serverData.error}</span>}
    </div>
  )
}
