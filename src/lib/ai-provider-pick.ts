// The chat's provider: the chosen one while it still exists, otherwise the first (the
// default), or '' when none are configured.
export function pickProvider(selectedId: string, providers: readonly { id: string }[]): string {
  if (providers.some((p) => p.id === selectedId)) return selectedId
  return providers[0]?.id ?? ''
}
