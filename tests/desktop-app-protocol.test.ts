import { describe, it, expect } from 'vitest'
import { APP_ORIGIN, forwardToBackend } from '../desktop/app-protocol'
import { DESKTOP_TOKEN_HEADER } from '../server/lib/settings/token-gate'

const backend = { origin: 'http://127.0.0.1:41234', token: 'launch-token-0123456789-0123456789-abc' }

// Records what would have been sent to the backend and answers 200.
function fakeFetch() {
  const calls: { url: string; init: RequestInit & { duplex?: string } }[] = []
  const fetch = async (url: string, init: RequestInit & { duplex?: string }) => {
    calls.push({ url, init })
    return new Response('from backend', { status: 200, headers: { 'content-type': 'text/plain' } })
  }
  return { calls, fetch }
}

describe('forwardToBackend', () => {
  it('serves the window from app://pgconsole', () => {
    expect(APP_ORIGIN).toBe('app://pgconsole')
  })

  it('forwards a page request to the same path and query on the backend, with the token', async () => {
    const { calls, fetch } = fakeFetch()
    const response = await forwardToBackend(new Request(`${APP_ORIGIN}/settings?connectionId=a%2Fb`), backend, fetch)
    expect(await response.text()).toBe('from backend')
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('http://127.0.0.1:41234/settings?connectionId=a%2Fb')
    expect(calls[0].init.method).toBe('GET')
    expect(new Headers(calls[0].init.headers).get(DESKTOP_TOKEN_HEADER)).toBe(backend.token)
    expect(calls[0].init.body).toBeNull()
  })

  it('streams a POST body through, keeping its content type', async () => {
    const { calls, fetch } = fakeFetch()
    const request = new Request(`${APP_ORIGIN}/query.v1.QueryService/ExecuteSQL`, {
      method: 'POST',
      headers: { 'content-type': 'application/connect+json' },
      body: '{"sql":"select 1"}',
    })
    await forwardToBackend(request, backend, fetch)
    const { init } = calls[0]
    expect(init.method).toBe('POST')
    expect(init.duplex).toBe('half')
    expect(new Headers(init.headers).get('content-type')).toBe('application/connect+json')
    expect(await new Response(init.body).text()).toBe('{"sql":"select 1"}')
  })

  it('drops the headers Chromium adds about the page, which net.fetch refuses (Origin, Sec-Fetch-*)', async () => {
    const { calls, fetch } = fakeFetch()
    const request = new Request(`${APP_ORIGIN}/assets/index.js`, {
      headers: { origin: APP_ORIGIN, 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'script', accept: '*/*' },
    })
    await forwardToBackend(request, backend, fetch)
    const headers = new Headers(calls[0].init.headers)
    expect([...headers.keys()].sort()).toEqual(['accept', DESKTOP_TOKEN_HEADER])
  })

  it("puts the launch's token in place of any token header the page sends", async () => {
    const { calls, fetch } = fakeFetch()
    await forwardToBackend(new Request(`${APP_ORIGIN}/`, { headers: { [DESKTOP_TOKEN_HEADER]: 'guess' } }), backend, fetch)
    expect(new Headers(calls[0].init.headers).get(DESKTOP_TOKEN_HEADER)).toBe(backend.token)
  })

  it('answers 404 for another app:// host without asking the backend', async () => {
    const { calls, fetch } = fakeFetch()
    const response = await forwardToBackend(new Request('app://other/'), backend, fetch)
    expect(response.status).toBe(404)
    expect(calls).toHaveLength(0)
  })

  it('answers 503 while there is no backend (between a crash and Restart)', async () => {
    const { calls, fetch } = fakeFetch()
    const response = await forwardToBackend(new Request(`${APP_ORIGIN}/`), undefined, fetch)
    expect(response.status).toBe(503)
    expect(calls).toHaveLength(0)
  })
})
