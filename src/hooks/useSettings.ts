import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { PartialMessage } from '@bufbuild/protobuf'
import { settingsClient } from '@/lib/connect-client'
import type { AIProviderInput, ExportServersRequest, ImportServersRequest, ServerInput } from '@/gen/settings_pb'
import { connectionKeys } from './useQuery'

export const settingsKeys = {
  servers: ['settings', 'servers'] as const,
  aiProviders: ['settings', 'ai-providers'] as const,
}

// The AI features list providers under this key (Chat.tsx).
const AI_FEATURE_PROVIDERS_KEY = ['ai', 'providers']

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
  const refetchAI = useRefetchAIAfterChange()
  return useMutation({
    mutationFn: (content: string) => settingsClient.importToml({ content }),
    // An import can add AI providers too.
    onSuccess: () => Promise.all([refetch(), refetchAI()]),
  })
}

export function useExportServers() {
  return useMutation({
    mutationFn: (req: PartialMessage<ExportServersRequest>) => settingsClient.exportServers(req),
  })
}

// A dry run only reads the file, so there is nothing to refetch after it.
export function useImportServers() {
  const refetch = useRefetchAfterChange()
  return useMutation({
    mutationFn: (req: PartialMessage<ImportServersRequest>) => settingsClient.importServers(req),
    onSuccess: (_res, req) => (req.dryRun ? undefined : refetch()),
  })
}

// Saved AI providers, the default first. Settings mode only.
export function useSavedAIProviders() {
  return useQuery({
    queryKey: settingsKeys.aiProviders,
    queryFn: async () => (await settingsClient.listAIProviders({})).providers,
  })
}

// After any change, refetch the settings list and the AI features' provider list, so an
// open chat sees the change.
function useRefetchAIAfterChange() {
  const queryClient = useQueryClient()
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: settingsKeys.aiProviders }),
      queryClient.invalidateQueries({ queryKey: AI_FEATURE_PROVIDERS_KEY }),
    ])
}

export function useListAIModels() {
  return useMutation({
    mutationFn: (provider: PartialMessage<AIProviderInput>) => settingsClient.listAIModels({ provider }),
  })
}

export function useTestAIProvider() {
  return useMutation({
    mutationFn: (provider: PartialMessage<AIProviderInput>) => settingsClient.testAIProvider({ provider }),
  })
}

export function useSaveAIProvider() {
  const refetch = useRefetchAIAfterChange()
  return useMutation({
    mutationFn: (provider: PartialMessage<AIProviderInput>) => settingsClient.saveAIProvider({ provider }),
    onSuccess: refetch,
  })
}

export function useDeleteAIProvider() {
  const refetch = useRefetchAIAfterChange()
  return useMutation({
    mutationFn: (id: string) => settingsClient.deleteAIProvider({ id }),
    onSuccess: refetch,
  })
}

export function useSetDefaultAIProvider() {
  const refetch = useRefetchAIAfterChange()
  return useMutation({
    mutationFn: (id: string) => settingsClient.setDefaultAIProvider({ id }),
    onSuccess: refetch,
  })
}
