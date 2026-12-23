import { useEffect, useEffectEvent, useState } from 'react'
import type { MenuCommand } from '@/lib/desktop'
import { useConnections } from '@/hooks/useQuery'
import { useConnectionPermissions } from '@/hooks/usePermissions'
import { toastManager } from '../ui/toast'
import { RunErrorsDialog, RunSqlFileDialog, type ChosenSqlFile } from './RunSqlFileDialog'
import { DumpSqlFileDialog } from './DumpSqlFileDialog'

// Desktop app only (SPEC-sql-files.md): File → Run SQL File… and Dump SQL File… for the open
// database. Runs need read at least (the backend checks each statement's own permissions as it
// runs it); dumps need read and export.
export function SqlFileCommands({ connectionId, selectedSchema }: { connectionId: string; selectedSchema: string | null }) {
  const [runFile, setRunFile] = useState<ChosenSqlFile | null>(null)
  const [dumping, setDumping] = useState(false)
  const { hasRead, hasExport } = useConnectionPermissions(connectionId)
  const database = useConnections().data?.find((c) => c.id === connectionId)?.database ?? ''
  // As the editor runs queries: the selected schema, then public.
  const searchPath = selectedSchema ? (selectedSchema === 'public' ? 'public' : `${selectedSchema}, public`) : ''

  const onMenuCommand = useEffectEvent(async (command: MenuCommand) => {
    if (command === 'dump-sql-file') {
      if (hasRead && hasExport) setDumping(true)
      else toastManager.add({ type: 'error', title: `You can't dump ${database}`, description: 'Dumping needs the read and export permissions.' })
      return
    }
    if (command !== 'run-sql-file') return
    if (!hasRead) {
      toastManager.add({ type: 'error', title: `You can't run SQL files on ${database}`, description: 'Running a file needs the read permission.' })
      return
    }
    try {
      const chosen = await window.pgconsoleDesktop!.chooseSqlFile()
      if (chosen) setRunFile(chosen)  // null: the Open dialog was closed
    } catch (err) {
      toastManager.add({ type: 'error', title: "Couldn't open the file", description: err instanceof Error ? err.message : String(err) })
    }
  })

  useEffect(() => {
    const desktop = window.pgconsoleDesktop
    if (!desktop || !connectionId) return
    return desktop.onMenuCommand((command) => void onMenuCommand(command))
  }, [connectionId])

  return (
    <>
      {runFile && (
        <RunSqlFileDialog
          connectionId={connectionId}
          database={database}
          searchPath={searchPath}
          file={runFile}
          onClose={() => setRunFile(null)}
        />
      )}
      <RunErrorsDialog />
      {dumping && <DumpSqlFileDialog connectionId={connectionId} source={{ kind: 'menu', schema: selectedSchema }} onClose={() => setDumping(false)} />}
    </>
  )
}
