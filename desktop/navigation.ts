// Where a URL the window tries to open may go: stay in the app (the backend's origin), the
// OS browser (any other http/https page), or nowhere (file:, javascript:, data:, ...).
export type NavigationDecision = 'app' | 'external' | 'deny'

export function navigationDecision(url: string, appOrigin: string): NavigationDecision {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return 'deny'
  }
  if (parsed.origin === appOrigin) return 'app'
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return 'external'
  return 'deny'
}
