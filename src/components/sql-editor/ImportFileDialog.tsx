import { useEffect, useState } from 'react'
import { ConnectError, Code } from '@connectrpc/connect'
import { useQueryClient } from '@tanstack/react-query'
import { AlertCircle, FileUp, KeyRound, Upload } from 'lucide-react'
import { Dialog, DialogPopup, DialogHeader, DialogTitle, DialogDescription, DialogPanel, DialogFooter } from '@/components/ui/dialog'
import { Alert, AlertTitle, AlertDescription } from '@/components/ui/alert'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/components/ui/select'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Button } from '@/components/ui/button'
import { Table, TableHeader, TableBody, TableHead, TableRow, TableCell } from '@/components/ui/table'
import { toastManager } from '@/components/ui/toast'
import { importFromFile, invalidateSchemaQueries, useColumns, useImportPreview, type ImportFileOptions } from '@/hooks/useQuery'

// Desktop app only (SPEC-data-import.md): choose a file in the Open dialog, check how it reads
// and which file column goes to each table column (or, for a new table, each column's name
// and type), then the backend loads it in one transaction while a notice shows the progress.

export type ImportTarget = { kind: 'table'; schema: string; table: string } | { kind: 'new'; schema: string }

const FORMATS = [
  { value: 'csv', label: 'CSV' },
  { value: 'tsv', label: 'TSV' },
  { value: 'xlsx', label: 'Excel' },
  { value: 'json', label: 'JSON' },
]
const DELIMITERS = [
  { value: ',', label: 'Comma' },
  { value: ';', label: 'Semicolon' },
  { value: '\t', label: 'Tab' },
  { value: '|', label: 'Pipe' },
]
const MODES = [
  { value: 'append', label: 'Append', description: "adds the file's rows" },
  { value: 'replace', label: 'Replace', description: "deletes the table's rows first" },
  { value: 'upsert', label: 'Upsert', description: 'updates the rows whose primary key is in the file, adds the rest' },
] as const
type ImportMode = (typeof MODES)[number]['value']

const DETECT = 'detect'
const DEFAULT = 'default'  // a table column that takes its default

const formatOf = (fileName: string) => {
  const extension = fileName.split('.').pop()?.toLowerCase()
  return FORMATS.some((f) => f.value === extension) ? extension! : 'csv'
}
const delimiterLabel = (value: string) => DELIMITERS.find((d) => d.value === value)?.label ?? value
const nameKey = (name: string) => name.trim().toLowerCase()
const withoutExtension = (fileName: string) => fileName.replace(/\.[^.]*$/, '')

// The error notice of the last import that failed, while it shows. Notices sit above
// dialogs, where this one would cover the next import dialog's Import button, so that
// dialog closes it and shows its message instead.
let failedImport: { toastId: string; title: string; description: string } | undefined
const bytes = (text: string) => new TextEncoder().encode(text).length

interface NewColumn {
  fileColumn: number
  include: boolean
  name: string
  type: string
}

// Postgres cuts a name longer than 63 bytes, and two columns can't share one.
function newTableProblem(table: string, columns: NewColumn[]): string {
  if (!table) return 'The table needs a name'
  if (bytes(table) > 63) return 'The table name is longer than 63 bytes'
  const included = columns.filter((column) => column.include)
  if (included.length === 0) return 'Choose at least one column'
  const seen = new Set<string>()
  for (const column of included) {
    const name = column.name.trim()
    if (!name) return `Column ${column.fileColumn + 1} needs a name`
    if (bytes(name) > 63) return `The column name "${name}" is longer than 63 bytes`
    if (seen.has(name)) return `Two columns are named "${name}"`
    seen.add(name)
    if (!column.type.trim()) return `Column "${name}" needs a type`
  }
  return ''
}

export function ImportFileDialog({ connectionId, target, onClose }: {
  connectionId: string
  target: ImportTarget
  onClose: () => void
}) {
  const queryClient = useQueryClient()
  const [earlierFailure] = useState(() => failedImport)
  useEffect(() => {
    if (earlierFailure) toastManager.close(earlierFailure.toastId)
  }, [earlierFailure])
  const [file, setFile] = useState<{ token: string; fileName: string } | null>(null)
  const [format, setFormat] = useState('csv')
  const [header, setHeader] = useState(true)
  const [delimiter, setDelimiter] = useState('')
  const [sheet, setSheet] = useState('')
  const [mode, setMode] = useState<ImportMode>('append')
  const [choosing, setChoosing] = useState(false)
  const [chooseError, setChooseError] = useState('')
  const [tableName, setTableName] = useState<string | null>(null)  // null: the file's name
  const existing = target.kind === 'table' ? target : undefined
  const newName = (tableName ?? withoutExtension(file?.fileName ?? '')).trim()
  const label = `${target.schema}.${existing ? existing.table : newName}`

  const options: ImportFileOptions = { format, header, delimiter: format === 'csv' ? delimiter : '', sheet: format === 'xlsx' ? sheet : '' }
  const preview = useImportPreview(connectionId, file?.token, options)
  const { data: tableColumns } = useColumns(connectionId, target.schema, existing?.table ?? '')
  const columns = (tableColumns ?? []).filter((column) => !column.isGenerated)
  const fileColumns = preview.data?.columns ?? []

  // Each table column takes the file column of the same name to start with; a choice made
  // here holds until the file's columns change.
  const fileColumnsKey = fileColumns.map((column) => column.name).join('\u0000')
  const [chosen, setChosen] = useState<{ key: string; values: Record<string, string> }>({ key: '', values: {} })
  const byName = new Map<string, string>()
  fileColumns.forEach((column, i) => { if (!byName.has(nameKey(column.name))) byName.set(nameKey(column.name), String(i)) })
  const matchOf = (column: string) =>
    (chosen.key === fileColumnsKey ? chosen.values[column] : undefined) ?? byName.get(nameKey(column)) ?? DEFAULT
  const setMatch = (column: string, value: string) =>
    setChosen((current) => ({ key: fileColumnsKey, values: { ...(current.key === fileColumnsKey ? current.values : {}), [column]: value } }))

  const keyColumns = columns.filter((column) => column.isPrimaryKey).map((column) => column.name)
  const unmatchedKeys = keyColumns.filter((key) => matchOf(key) === DEFAULT)
  const upsertProblem = keyColumns.length === 0
    ? `${label} has no primary key`
    : unmatchedKeys.length > 0 ? `match ${unmatchedKeys.join(', ')} to use it` : ''
  const chosenMode: ImportMode = mode === 'upsert' && upsertProblem ? 'append' : mode
  const matched = columns.filter((column) => matchOf(column.name) !== DEFAULT)
  const previewError = preview.error ? ConnectError.from(preview.error).rawMessage : ''

  // A new table: each file column with its name and guessed type, both changeable, and a box
  // to leave it out. Changes hold until the file's columns change.
  const [edits, setEdits] = useState<{ key: string; values: Record<number, Partial<NewColumn>> }>({ key: '', values: {} })
  const newColumns: NewColumn[] = fileColumns.map((column, i) => ({
    fileColumn: i,
    include: true,
    name: column.name.trim(),
    type: column.type,
    ...(edits.key === fileColumnsKey ? edits.values[i] : undefined),
  }))
  const editColumn = (i: number, change: Partial<NewColumn>) =>
    setEdits((current) => {
      const values = current.key === fileColumnsKey ? current.values : {}
      return { key: fileColumnsKey, values: { ...values, [i]: { ...values[i], ...change } } }
    })
  const problem = existing ? '' : newTableProblem(newName, newColumns)

  const handleChoose = async () => {
    setChooseError('')
    setChoosing(true)
    try {
      const picked = await window.pgconsoleDesktop!.chooseImportFile()
      if (!picked) return  // the Open dialog was closed
      setFile(picked)
      setFormat(formatOf(picked.fileName))
      setDelimiter('')
      setSheet('')
      setTableName(null)
    } catch (err) {
      setChooseError(err instanceof Error ? err.message : String(err))
    } finally {
      setChoosing(false)
    }
  }

  const handleImport = () => {
    if (!file) return
    onClose()
    void runFileImport({
      request: existing
        ? {
          connectionId,
          fileToken: file.token,
          options,
          schema: target.schema,
          table: existing.table,
          mode: chosenMode,
          columns: matched.map((column) => ({ name: column.name, fileColumn: Number(matchOf(column.name)) })),
        }
        : {
          connectionId,
          fileToken: file.token,
          options,
          schema: target.schema,
          table: newName,
          createTable: true,
          mode: 'append',
          columns: newColumns
            .filter((column) => column.include)
            .map((column) => ({ name: column.name.trim(), fileColumn: column.fileColumn, type: column.type.trim() })),
        },
      label,
      fileName: file.fileName,
      onImported: () => invalidateSchemaQueries(queryClient, connectionId),
    })
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !choosing && onClose()}>
      <DialogPopup className="max-w-2xl">
        <form
          className="contents"
          onSubmit={(e) => {
            e.preventDefault()
            handleImport()
          }}
        >
          <DialogHeader>
            <DialogTitle>{existing ? `Import into ${label}` : `Import into a new table in ${target.schema}`}</DialogTitle>
            <DialogDescription>Loads a CSV, TSV, Excel or JSON file in one transaction: all of it, or nothing.</DialogDescription>
          </DialogHeader>
          <DialogPanel className="space-y-4">
            {earlierFailure && (
              <Alert variant="error">
                <AlertCircle />
                <AlertTitle>{earlierFailure.title}</AlertTitle>
                <AlertDescription>{earlierFailure.description}</AlertDescription>
              </Alert>
            )}
            <section className="space-y-3">
              <h3 className="text-sm font-medium">1. File</h3>
              <div className="flex items-center gap-2">
                <Button type="button" variant="outline" onClick={handleChoose} disabled={choosing}>
                  <FileUp />
                  Choose File…
                </Button>
                <span className="truncate text-sm text-muted-foreground">{file ? file.fileName : 'No file chosen'}</span>
              </div>
              {chooseError && <p className="text-sm text-destructive">{chooseError}</p>}
              {file && (
                <div className="flex flex-wrap items-end gap-4">
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="import-format">Format</Label>
                    <Select value={format} onValueChange={(value) => value && setFormat(value)}>
                      <SelectTrigger id="import-format" className="w-32">
                        <SelectValue>{FORMATS.find((f) => f.value === format)?.label}</SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        {FORMATS.map((f) => <SelectItem key={f.value} value={f.value}>{f.label}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </div>
                  {format === 'csv' && (
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor="import-delimiter">Delimiter</Label>
                      <Select value={delimiter || DETECT} onValueChange={(value) => setDelimiter(!value || value === DETECT ? '' : value)}>
                        <SelectTrigger id="import-delimiter" className="w-44">
                          <SelectValue>
                            {delimiter ? delimiterLabel(delimiter) : `Detect${preview.data?.delimiter ? ` (${delimiterLabel(preview.data.delimiter)})` : ''}`}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={DETECT}>Detect</SelectItem>
                          {DELIMITERS.map((d) => <SelectItem key={d.label} value={d.value}>{d.label}</SelectItem>)}
                        </SelectContent>
                      </Select>
                    </div>
                  )}
                  {format === 'xlsx' && (preview.data?.sheets.length ?? 0) > 0 && (
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor="import-sheet">Sheet</Label>
                      <Select value={sheet || preview.data!.sheets[0]} onValueChange={(value) => value && setSheet(value)}>
                        <SelectTrigger id="import-sheet" className="w-44">
                          <SelectValue>{sheet || preview.data!.sheets[0]}</SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          {preview.data!.sheets.map((name) => <SelectItem key={name} value={name}>{name}</SelectItem>)}
                        </SelectContent>
                      </Select>
                    </div>
                  )}
                  {format !== 'json' && (
                    <label className="flex h-9 cursor-pointer items-center gap-2 text-sm">
                      <Checkbox checked={header} onCheckedChange={(on) => setHeader(on === true)} aria-label="The first row holds the column names" />
                      The first row holds the column names
                    </label>
                  )}
                </div>
              )}
            </section>

            {file && (
              <section className="space-y-3">
                <h3 className="text-sm font-medium">2. Columns</h3>
                {previewError ? (
                  <p className="text-sm text-destructive">{previewError}</p>
                ) : !preview.data ? (
                  <p className="text-sm text-muted-foreground">Reading the file…</p>
                ) : (
                  <>
                    <div className="max-h-48 overflow-auto rounded-md border">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            {fileColumns.map((column, i) => <TableHead key={i} className="whitespace-nowrap">{column.name}</TableHead>)}
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {preview.data.rows.map((row, r) => (
                            <TableRow key={r}>
                              {row.values.map((value, i) => (
                                <TableCell key={i} className="max-w-48 truncate whitespace-nowrap">
                                  {value.text === undefined ? <span className="italic text-muted-foreground">NULL</span> : value.text}
                                </TableCell>
                              ))}
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                    {!existing ? (
                      <>
                        <div className="flex flex-col gap-1.5">
                          <Label htmlFor="import-table-name">Table name</Label>
                          <Input id="import-table-name" value={tableName ?? withoutExtension(file.fileName)} onChange={(e) => setTableName(e.target.value)} />
                        </div>
                        <div className="grid grid-cols-[auto_minmax(0,1fr)_minmax(0,1fr)] items-center gap-x-3 gap-y-2">
                          <span />
                          <span className="text-xs font-medium text-muted-foreground">Column</span>
                          <span className="text-xs font-medium text-muted-foreground">Type</span>
                          {newColumns.map((column) => (
                            <div key={column.fileColumn} className="contents">
                              <Checkbox
                                checked={column.include}
                                onCheckedChange={(on) => editColumn(column.fileColumn, { include: on === true })}
                                aria-label={`Import column ${column.fileColumn + 1}`}
                              />
                              <Input
                                value={column.name}
                                onChange={(e) => editColumn(column.fileColumn, { name: e.target.value })}
                                disabled={!column.include}
                                aria-label={`Name of column ${column.fileColumn + 1}`}
                              />
                              <Input
                                value={column.type}
                                onChange={(e) => editColumn(column.fileColumn, { type: e.target.value })}
                                disabled={!column.include}
                                aria-label={`Type of column ${column.fileColumn + 1}`}
                                className="font-mono"
                              />
                            </div>
                          ))}
                        </div>
                        {problem && <p className="text-sm text-destructive">{problem}</p>}
                      </>
                    ) : (
                    <>
                    <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-center gap-x-4 gap-y-2">
                      <span className="text-xs font-medium text-muted-foreground">Table column</span>
                      <span className="text-xs font-medium text-muted-foreground">From the file</span>
                      {columns.map((column) => (
                        <div key={column.name} className="contents">
                          <span className="flex min-w-0 items-center gap-1.5 text-sm">
                            {column.isPrimaryKey && <KeyRound className="size-3.5 shrink-0 text-warning-foreground" aria-label="Primary key" />}
                            <span className="truncate">{column.name}</span>
                            <span className="shrink-0 text-xs text-muted-foreground">{column.type}</span>
                          </span>
                          <Select value={matchOf(column.name)} onValueChange={(value) => value && setMatch(column.name, value)}>
                            <SelectTrigger aria-label={`File column for ${column.name}`}>
                              <SelectValue>
                                {matchOf(column.name) === DEFAULT ? 'Default' : fileColumns[Number(matchOf(column.name))]?.name}
                              </SelectValue>
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value={DEFAULT}>Default</SelectItem>
                              {fileColumns.map((fileColumn, i) => <SelectItem key={i} value={String(i)}>{fileColumn.name}</SelectItem>)}
                            </SelectContent>
                          </Select>
                        </div>
                      ))}
                    </div>
                    <RadioGroup value={chosenMode} onValueChange={(value) => setMode(value as ImportMode)} aria-label="Mode" className="gap-1.5">
                      {MODES.map((m) => {
                        const disabled = m.value === 'upsert' && !!upsertProblem
                        return (
                          <label key={m.value} className={`flex items-center gap-2 text-sm ${disabled ? 'text-muted-foreground' : 'cursor-pointer'}`}>
                            <RadioGroupItem value={m.value} aria-label={m.label} disabled={disabled} />
                            <span className="font-medium">{m.label}</span>
                            <span className={disabled ? '' : 'text-muted-foreground'}>{disabled ? upsertProblem : m.description}</span>
                          </label>
                        )
                      })}
                    </RadioGroup>
                    </>
                    )}
                  </>
                )}
              </section>
            )}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={choosing}>
              Cancel
            </Button>
            <Button type="submit" disabled={choosing || !preview.data || !!previewError || (existing ? matched.length === 0 : !!problem)}>
              <Upload />
              Import
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  )
}

const rowsText = (rows: number) => `${rows.toLocaleString('en-US')} row${rows === 1 ? '' : 's'}`

// One notice, updated in place: progress with Cancel, then the result. An error stays until
// it is dismissed, or until the next import dialog takes it (see failedImport).
async function runFileImport({ request, label, fileName, onImported }: {
  request: Parameters<typeof importFromFile>[0]
  label: string
  fileName: string
  onImported: () => void
}) {
  const controller = new AbortController()
  const toastId = toastManager.add({
    type: 'loading',
    title: `Importing into ${label}`,
    description: `From ${fileName}`,
    timeout: 0,
    actionProps: { children: 'Cancel', onClick: () => controller.abort() },
  })
  try {
    const result = await importFromFile(request, {
      signal: controller.signal,
      onProgress: (rows) => toastManager.update(toastId, { title: `Importing into ${label}: ${rowsText(rows)}` }),
    })
    onImported()
    toastManager.update(toastId, {
      type: 'success',
      title: `Imported ${rowsText(result.rows)} into ${label}`,
      description: `From ${fileName}`,
      timeout: 15_000,
      actionProps: undefined,
    })
  } catch (err) {
    const cancelled = controller.signal.aborted || ConnectError.from(err).code === Code.Canceled
    if (cancelled) {
      toastManager.update(toastId, { type: 'info', title: `Import into ${label} cancelled`, description: 'Nothing was changed', timeout: 5_000, actionProps: undefined })
      return
    }
    const failure = { toastId, title: `Couldn't import into ${label}`, description: ConnectError.from(err).rawMessage }
    failedImport = failure
    toastManager.update(toastId, {
      type: 'error',
      title: failure.title,
      description: failure.description,
      timeout: 0,
      actionProps: undefined,
      onClose: () => {
        if (failedImport === failure) failedImport = undefined
      },
    })
  }
}

