import { useState } from 'react'
import { Loader2, Pencil, Plus, Star, Trash2 } from 'lucide-react'
import { Table, TableHeader, TableBody, TableHead, TableRow, TableCell } from '@/components/ui/table'
import {
  AlertDialog,
  AlertDialogPopup,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogClose,
} from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { toastManager } from '@/components/ui/toast'
import { useDeleteAIProvider, useSavedAIProviders, useSetDefaultAIProvider } from '@/hooks/useSettings'
import type { AIProvider } from '@/gen/settings_pb'
import { AI_VENDORS, AI_VENDOR_LABELS } from './ai-vendors'
import { AIProviderDialog } from './AIProviderDialog'

function KeyStatus({ provider }: { provider: AIProvider }) {
  if (provider.apiKeyUnreadable) return <span className="text-warning-foreground">Can't be read on this computer</span>
  if (provider.hasApiKey) return <span className="text-muted-foreground">Saved</span>
  return <span className="text-muted-foreground">None</span>
}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err))

export function AIProvidersSection() {
  const { data: providers, isLoading, error } = useSavedAIProviders()
  const setDefault = useSetDefaultAIProvider()
  const deleteProvider = useDeleteAIProvider()
  const [deleting, setDeleting] = useState<AIProvider | null>(null)
  // null: closed; {}: adding; { provider }: editing it.
  const [dialog, setDialog] = useState<{ provider?: AIProvider } | null>(null)

  const handleDelete = async () => {
    if (!deleting) return
    try {
      await deleteProvider.mutateAsync(deleting.id)
      setDeleting(null)
    } catch (err) {
      toastManager.add({ type: 'error', title: `Couldn't delete ${deleting.name}`, description: errorMessage(err) })
    }
  }

  const handleMakeDefault = (provider: AIProvider) =>
    setDefault.mutate(provider.id, {
      onError: (err) => toastManager.add({ type: 'error', title: `Couldn't make ${provider.name} the default`, description: errorMessage(err) }),
    })

  // One provider per vendor, so Add offers only the vendors not saved yet.
  const missingVendors = AI_VENDORS.filter((vendor) => !providers?.some((p) => p.vendor === vendor))
  const nextDefault = deleting && providers?.[0]?.id === deleting.id ? providers[1] : undefined
  const deleteNote = [
    deleting?.hasApiKey && 'Its saved key is deleted too.',
    nextDefault && `${nextDefault.name} becomes the default.`,
  ].filter(Boolean).join(' ')

  return (
    <section className="space-y-4">
      <div className="flex items-end justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold">AI providers</h2>
          <p className="text-sm text-muted-foreground">
            The AI assistant, rewrite, explain, fix and risk assessment use these. Features without a provider picker use the default.
          </p>
        </div>
        <Button className="shrink-0" disabled={isLoading || !!error || missingVendors.length === 0} onClick={() => setDialog({})}>
          <Plus />
          Add provider
        </Button>
      </div>

      {isLoading ? (
        <p className="text-sm text-muted-foreground">Loading...</p>
      ) : error ? (
        <p className="text-sm text-destructive">Couldn't load AI providers: {error.message}</p>
      ) : !providers?.length ? (
        <p className="text-sm text-muted-foreground">No AI providers yet.</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Provider</TableHead>
              <TableHead>Name</TableHead>
              <TableHead>Model</TableHead>
              <TableHead>Endpoint</TableHead>
              <TableHead>Key</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {providers.map((provider, index) => {
              const settingDefault = setDefault.isPending && setDefault.variables === provider.id
              return (
                <TableRow key={provider.id}>
                  <TableCell>
                    <div className="flex items-center gap-2">
                      <span className="font-medium">{AI_VENDOR_LABELS[provider.vendor] ?? provider.vendor}</span>
                      {index === 0 && <Badge variant="info">Default</Badge>}
                    </div>
                  </TableCell>
                  <TableCell>{provider.name}</TableCell>
                  <TableCell className="max-w-xs truncate" title={provider.model}>{provider.model}</TableCell>
                  <TableCell className="max-w-xs truncate text-muted-foreground" title={provider.baseUrl}>{provider.baseUrl || '—'}</TableCell>
                  <TableCell><KeyStatus provider={provider} /></TableCell>
                  <TableCell>
                    <div className="flex justify-end gap-1">
                      {index > 0 && (
                        <Button variant="ghost" size="sm" disabled={settingDefault} onClick={() => handleMakeDefault(provider)}>
                          {settingDefault ? <Loader2 className="animate-spin" /> : <Star />}
                          Make default
                        </Button>
                      )}
                      <Button variant="ghost" size="sm" onClick={() => setDialog({ provider })}>
                        <Pencil />
                        Edit
                      </Button>
                      <Button variant="ghost" size="sm" onClick={() => setDeleting(provider)}>
                        <Trash2 />
                        Delete
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      )}

      {dialog && <AIProviderDialog provider={dialog.provider} vendors={missingVendors} onClose={() => setDialog(null)} />}

      <AlertDialog open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {deleting?.name}?</AlertDialogTitle>
            {deleteNote && <AlertDialogDescription>{deleteNote}</AlertDialogDescription>}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
            <Button variant="destructive" onClick={handleDelete} disabled={deleteProvider.isPending}>
              {deleteProvider.isPending && <Loader2 className="animate-spin" />}
              Delete provider
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </section>
  )
}
