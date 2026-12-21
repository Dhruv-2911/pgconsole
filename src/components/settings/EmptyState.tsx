import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { FileUp, Plus, Server, Upload } from 'lucide-react'
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle, EmptyDescription, EmptyContent } from '@/components/ui/empty'
import { Button } from '@/components/ui/button'
import { useServers } from '@/hooks/useSettings'
import { ImportServersDialog } from './ImportServersDialog'
import { ImportTomlDialog } from './ImportTomlDialog'
import { ServerDialog } from './ServerDialog'

// The editor route in settings mode when there is no database to open yet.
export function EmptyState() {
  const navigate = useNavigate()
  const { data: servers, isLoading } = useServers()
  const [dialog, setDialog] = useState<'add' | 'import' | 'import-servers' | null>(null)

  if (isLoading) return null

  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Server />
        </EmptyMedia>
        {servers?.length ? (
          <>
            <EmptyTitle>No databases yet</EmptyTitle>
            <EmptyDescription>
              None of your saved servers has a database listed. Test or refresh them in Settings.
            </EmptyDescription>
          </>
        ) : (
          <>
            <EmptyTitle>No servers yet</EmptyTitle>
            <EmptyDescription>
              Add a Postgres server, and pgconsole lists every database its login can connect to.
            </EmptyDescription>
          </>
        )}
      </EmptyHeader>
      <EmptyContent>
        {servers?.length ? (
          <Button onClick={() => navigate('/settings')}>Open Settings</Button>
        ) : (
          <div className="flex gap-2">
            <Button onClick={() => setDialog('add')}>
              <Plus />
              Add server
            </Button>
            <Button variant="outline" onClick={() => setDialog('import-servers')}>
              <Upload />
              Import servers
            </Button>
            <Button variant="outline" onClick={() => setDialog('import')}>
              <FileUp />
              Import pgconsole.toml
            </Button>
          </div>
        )}
      </EmptyContent>
      {dialog === 'add' && <ServerDialog onClose={() => setDialog(null)} />}
      {dialog === 'import' && <ImportTomlDialog onClose={() => setDialog(null)} />}
      {dialog === 'import-servers' && <ImportServersDialog onClose={() => setDialog(null)} />}
    </Empty>
  )
}
