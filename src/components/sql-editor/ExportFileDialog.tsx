import { useState } from 'react'
import { ConnectError, Code } from '@connectrpc/connect'
import { Download } from 'lucide-react'
import { Dialog, DialogPopup, DialogHeader, DialogTitle, DialogDescription, DialogPanel, DialogFooter } from '@/components/ui/dialog'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Button } from '@/components/ui/button'
import { toastManager } from '@/components/ui/toast'
import { exportToFile, useTableInfo } from '@/hooks/useQuery'
import { defaultFileName, exceedsExcelLimit, excelLimitWarning, formatsFor, type ExportFileSource } from '@/lib/export/files'
import type { ExportFormat } from '@/lib/export/formats'

// Desktop app only (SPEC-data-export.md): pick a format, then a file in the Save dialog; the
// backend writes every row while a notice shows the progress.
export function ExportFileDialog({ connectionId, source, onClose }: { connectionId: string; source: ExportFileSource; onClose: () => void }) {
  const [format, setFormat] = useState<ExportFormat>('csv')
  const [choosing, setChoosing] = useState(false)
  const [error, setError] = useState('')
  const isTable = source.kind === 'table'
  const { data: tableInfo } = useTableInfo(connectionId, isTable ? source.schema : '', isTable ? source.table : '')
  const label = isTable ? `${source.schema}.${source.table}` : 'query results'
  const estimate = tableInfo?.rowCount

  const handleExport = async () => {
    setError('')
    setChoosing(true)
    try {
      const chosen = await window.pgconsoleDesktop!.chooseExportFile({ defaultName: defaultFileName(source, format), format })
      if (!chosen) return  // the Save dialog was closed
      onClose()
      void runFileExport({ connectionId, source, format, label, ...chosen })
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
            handleExport()
          }}
        >
          <DialogHeader>
            <DialogTitle>Export {isTable ? label : 'query results'}</DialogTitle>
            <DialogDescription>
              {isTable ? 'Writes every row of the table' : 'Runs the query again and writes all of its rows'} to a file on this computer.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="space-y-3">
            <RadioGroup value={format} onValueChange={(value) => setFormat(value as ExportFormat)} aria-label="Format">
              {formatsFor(source).map((f) => (
                <label key={f.value} className="flex cursor-pointer items-center gap-2 text-sm">
                  <RadioGroupItem value={f.value} aria-label={f.label} />
                  {f.label}
                  <span className="text-muted-foreground">.{f.extension}</span>
                </label>
              ))}
            </RadioGroup>
            {format === 'xlsx' && estimate !== undefined && exceedsExcelLimit(estimate) && (
              <p className="text-sm text-warning-foreground">{excelLimitWarning(estimate)}</p>
            )}
            {error && <p className="text-sm text-destructive">{error}</p>}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={choosing}>
              Cancel
            </Button>
            <Button type="submit" disabled={choosing}>
              <Download />
              Export…
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  )
}

const rowsText = (rows: number) => `${rows.toLocaleString('en-US')} row${rows === 1 ? '' : 's'}`

// One notice, updated in place: progress with Cancel, then the result.
async function runFileExport({ connectionId, source, format, label, token, fileName }: {
  connectionId: string
  source: ExportFileSource
  format: ExportFormat
  label: string
  token: string
  fileName: string
}) {
  const controller = new AbortController()
  const toastId = toastManager.add({
    type: 'loading',
    title: `Exporting ${label}`,
    description: `To ${fileName}`,
    timeout: 0,
    actionProps: { children: 'Cancel', onClick: () => controller.abort() },
  })
  try {
    const result = await exportToFile(
      {
        connectionId,
        source: source.kind === 'table'
          ? { case: 'table', value: { schema: source.schema, table: source.table } }
          : { case: 'query', value: { sql: source.sql, searchPath: source.searchPath } },
        format,
        fileToken: token,
      },
      {
        signal: controller.signal,
        onProgress: (rows) => toastManager.update(toastId, { title: `Exporting ${label}: ${rowsText(rows)}` }),
      },
    )
    toastManager.update(toastId, {
      type: 'success',
      title: `Exported ${rowsText(result.rows)} to ${result.fileName}`,
      description: result.cellsCut > 0
        ? `${result.cellsCut.toLocaleString('en-US')} cell${result.cellsCut === 1 ? ' was' : 's were'} cut to Excel's 32,767 characters`
        : undefined,
      timeout: 15_000,
      actionProps: { children: 'Show in Folder', onClick: () => void window.pgconsoleDesktop?.showInFolder(token) },
    })
  } catch (err) {
    const cancelled = controller.signal.aborted || ConnectError.from(err).code === Code.Canceled
    toastManager.update(toastId, cancelled
      ? { type: 'info', title: `Export of ${label} cancelled`, description: `${fileName} was not written`, timeout: 5_000, actionProps: undefined }
      : { type: 'error', title: `Couldn't export ${label}`, description: ConnectError.from(err).rawMessage, timeout: 0, actionProps: undefined })
  }
}
