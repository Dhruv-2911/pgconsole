import { DESKTOP_TOKEN_HEADER } from '../server/lib/settings/token-gate'

// The window's fixed origin. The backend's port changes every launch, and localStorage
// (editor tabs, layout) belongs to an origin, so the window never uses the port itself.
export const APP_SCHEME = 'app'
const APP_HOST = 'pgconsole'
export const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`

export interface BackendTarget {
  origin: string // http://127.0.0.1:<port>
  token: string
}

type Fetch = (url: string, init: RequestInit & { duplex: 'half' }) => Promise<Response>

// Sends one app://pgconsole request to the backend, adding the launch's token.
export async function forwardToBackend(request: Request, backend: BackendTarget | undefined, fetch: Fetch): Promise<Response> {
  const url = new URL(request.url)
  if (url.host !== APP_HOST) return new Response('Not found', { status: 404 })
  if (!backend) return new Response('pgconsole is restarting its backend', { status: 503 })
  const headers = new Headers(request.headers)
  // Chromium describes the page in Origin and Sec-Fetch-*. net.fetch refuses Sec-* headers,
  // and an Origin turns the request into a cross-origin one, which the backend doesn't allow.
  for (const name of [...headers.keys()]) {
    if (name === 'origin' || name.startsWith('sec-')) headers.delete(name)
  }
  headers.set(DESKTOP_TOKEN_HEADER, backend.token)
  return fetch(`${backend.origin}${url.pathname}${url.search}`, {
    method: request.method,
    headers,
    body: request.body,
    duplex: 'half',
  })
}
