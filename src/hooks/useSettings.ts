import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { PartialMessage } from '@bufbuild/protobuf'
import { settingsClient } from '@/lib/connect-client'
import type { ServerInput } from '@/gen/settings_pb'
import { connectionKeys } from './useQuery'

export const settingsKeys = {
  servers: ['settings', 'servers'] as const,
}

// Saved servers with their discovery status. Settings mode only.
export function useServers(enabled = true) {
  return useQuery({
    queryKey: settingsKeys.servers,
    queryFn: async () => (await settingsClient.listServers({})).servers,
    enabled,
  })
}

// After any change, refetch the servers list and the connection picker, so the picker
// updates without a reload.
function useRefetchAfterChange() {
  const queryClient = useQueryClient()
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: settingsKeys.servers }),
      queryClient.invalidateQueries({ queryKey: connectionKeys.all }),
    ])
}

export function useTestServer() {
  return useMutation({
    mutationFn: (server: PartialMessage<ServerInput>) => settingsClient.testServer({ server }),
  })
}

export function useSaveServer() {
  const refetch = useRefetchAfterChange()
  return useMutation({
    mutationFn: (server: PartialMessage<ServerInput>) => settingsClient.saveServer({ server }),
    onSuccess: refetch,
  })
}

export function useDeleteServer() {
  const refetch = useRefetchAfterChange()
  return useMutation({
    mutationFn: (id: string) => settingsClient.deleteServer({ id }),
    onSuccess: refetch,
  })
}

export function useRefreshServerDatabases() {
  const refetch = useRefetchAfterChange()
  return useMutation({
    mutationFn: (id: string) => settingsClient.refreshServerDatabases({ id }),
    onSuccess: refetch,
  })
}

export function useImportToml() {
  const refetch = useRefetchAfterChange()
  return useMutation({
    mutationFn: (content: string) => settingsClient.importToml({ content }),
    onSuccess: refetch,
  })
}
