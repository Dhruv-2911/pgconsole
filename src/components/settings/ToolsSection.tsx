import { useState } from 'react'
import { ConnectError } from '@connectrpc/connect'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { settingsClient } from '@/lib/connect-client'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Button } from '@/components/ui/button'

const PG_DUMP_KEY = ['settings', 'pg-dump-path']

// The desktop app's pg_dump path (SPEC-sql-files.md): Dump SQL File… uses it before any other
// that can dump the server. Saving runs pg_dump --version, so only a pg_dump is kept.
export function ToolsSection() {
  const queryClient = useQueryClient()
  const { data: saved, isLoading, error } = useQuery({
    queryKey: PG_DUMP_KEY,
    queryFn: () => settingsClient.getPgDumpPath({}),
  })
  const save = useMutation({
    mutationFn: (path: string) => settingsClient.savePgDumpPath({ path }),
    onSuccess: (result) => queryClient.setQueryData(PG_DUMP_KEY, { path: result.path, version: result.version, error: '' }),
  })
  const [typed, setTyped] = useState<string | null>(null)  // null: the saved path
  const value = typed ?? saved?.path ?? ''

  const handleSave = () =>
    save.mutate(value, { onSuccess: () => setTyped(null) })

  return (
    <section className="space-y-4">
      <div>
        <h2 className="text-xl font-semibold">Tools</h2>
        <p className="text-sm text-muted-foreground">
          File → Dump SQL File… uses pg_dump. Leave this empty to use the one pgconsole comes with on Windows, or the
          newest installed one that can dump the server.
        </p>
      </div>
      {isLoading ? (
        <p className="text-sm text-muted-foreground">Loading...</p>
      ) : error ? (
        <p className="text-sm text-destructive">Couldn't load the pg_dump path: {ConnectError.from(error).rawMessage}</p>
      ) : (
        <form
          className="max-w-2xl space-y-2"
          onSubmit={(e) => {
            e.preventDefault()
            handleSave()
          }}
        >
          <Label htmlFor="pg-dump-path">pg_dump</Label>
          <div className="flex gap-2">
            <Input
              id="pg-dump-path"
              value={value}
              onChange={(e) => {
                setTyped(e.target.value)
                save.reset()
              }}
              placeholder="The full path to pg_dump"
              spellCheck={false}
              className="font-mono"
            />
            <Button type="submit" variant="outline" disabled={save.isPending}>
              Save
            </Button>
          </div>
          {save.error ? (
            <p className="text-sm text-destructive">{ConnectError.from(save.error).rawMessage}</p>
          ) : typed === null && saved?.error ? (
            <p className="text-sm text-destructive">{saved.error}</p>
          ) : typed === null && saved?.version ? (
            <p className="text-sm text-muted-foreground">pg_dump {saved.version}</p>
          ) : null}
        </form>
      )}
    </section>
  )
}
