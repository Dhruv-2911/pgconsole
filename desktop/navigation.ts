// Where a URL the window tries to open may go: stay in the app (app://pgconsole), the
// OS browser (any other http/https page), or nowhere (file:, javascript:, data:, ...).
export type NavigationDecision = 'app' | 'external' | 'deny'

export function navigationDecision(url: string, appOrigin: string): NavigationDecision {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return 'deny'
  }
  // Node's URL gives non-http schemes such as app: a "null" origin and keeps their host's
  // case, so compare scheme and lowercased host.
  if (`${parsed.protocol}//${parsed.host.toLowerCase()}` === appOrigin) return 'app'
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return 'external'
  return 'deny'
}
