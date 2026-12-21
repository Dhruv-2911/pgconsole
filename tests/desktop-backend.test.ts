import http from 'http'
import os from 'os'
import path from 'path'
import { EventEmitter } from 'events'
import { mkdtemp, writeFile } from 'fs/promises'
import type { AddressInfo } from 'net'
import express from 'express'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { parseArgs, selectStartupMode } from '../server/lib/settings/startup'
import { waitForInit, postReady, type ParentPort } from '../server/lib/settings/desktop'
import { desktopTokenGate, DESKTOP_TOKEN_HEADER } from '../server/lib/settings/token-gate'

const defaultDir = () => '/home/me/.config/pgconsole'
const KEY = Buffer.alloc(32, 7)
const TOKEN = 'a'.repeat(43)

// Stands in for Electron's process.parentPort: 'message' events carry { data }.
class FakeParentPort extends EventEmitter implements ParentPort {
  posted: unknown[] = []
  postMessage(message: unknown) {
    this.posted.push(message)
  }
  send(data: unknown) {
    this.emit('message', { data })
  }
}

describe('--desktop startup flag', () => {
  it('is read by parseArgs', () => {
    expect(parseArgs(['--desktop', '--data-dir', '/tmp/x'])).toEqual({ desktop: true, dataDir: '/tmp/x', demo: false })
  })

  it('starts settings mode in desktop form with the given data dir', () => {
    expect(selectStartupMode({ demo: false, desktop: true, dataDir: '/tmp/x' }, {}, defaultDir)).toEqual({ mode: 'settings', dataDir: '/tmp/x', desktop: true })
  })

  it('requires --data-dir', () => {
    expect(() => selectStartupMode({ demo: false, desktop: true }, {}, defaultDir)).toThrow('--desktop requires --data-dir')
  })

  it.each([
    ['--config', { config: 'a.toml', dataDir: '/tmp/x' }],
    ['--demo', { demo: true, dataDir: '/tmp/x' }],
  ])('cannot be combined with %s', (_flag, extra) => {
    expect(() => selectStartupMode({ demo: false, desktop: true, ...extra }, {}, defaultDir)).toThrow('--desktop cannot be combined with --config or --demo')
  })

  it('leaves the other modes unchanged', () => {
    expect(selectStartupMode({ demo: false, dataDir: '/tmp/x' }, {}, defaultDir)).toEqual({ mode: 'settings', dataDir: '/tmp/x' })
  })
})

describe('waitForInit', () => {
  it('returns the data key and token from a valid init message', async () => {
    const port = new FakeParentPort()
    const init = waitForInit(port, 1000)
    port.send({ type: 'init', dataKey: KEY.toString('base64'), token: TOKEN })
    const result = await init
    expect(result.dataKey.equals(KEY)).toBe(true)
    expect(result.token).toBe(TOKEN)
  })

  it.each([
    ['a key that is too short', { type: 'init', dataKey: Buffer.alloc(16, 1).toString('base64'), token: TOKEN }],
    ['a key that is not base64', { type: 'init', dataKey: '!!!not base64!!!', token: TOKEN }],
    ['a missing token', { type: 'init', dataKey: KEY.toString('base64') }],
    ['a token that is too short', { type: 'init', dataKey: KEY.toString('base64'), token: 'short' }],
    ['another message type', { type: 'hello', dataKey: KEY.toString('base64'), token: TOKEN }],
    ['a value that is not an object', 'init'],
  ])('rejects %s without echoing the message', async (_label, message) => {
    const port = new FakeParentPort()
    const init = waitForInit(port, 1000)
    port.send(message)
    const err = await init.catch((e: Error) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toBe('The desktop app sent an invalid init message')
    expect((err as Error).message).not.toContain(TOKEN)
  })

  it('gives up when no init message arrives in time', async () => {
    const port = new FakeParentPort()
    await expect(waitForInit(port, 30)).rejects.toThrow('No init message from the desktop app')
  })
})

describe('postReady', () => {
  it('reports the listening port to the desktop app', () => {
    const port = new FakeParentPort()
    postReady(port, 41234)
    expect(port.posted).toEqual([{ type: 'ready', port: 41234 }])
  })
})

describe('desktopTokenGate over HTTP', () => {
  let server: http.Server
  let base: string

  beforeAll(async () => {
    const staticDir = await mkdtemp(path.join(os.tmpdir(), 'pgc-gate-'))
    await writeFile(path.join(staticDir, 'index.html'), '<p>app</p>')
    const app = express()
    app.use(desktopTokenGate(TOKEN))
    app.get('/api/setting', (_req, res) => { res.json({ ok: true }) })
    app.use(express.static(staticDir))
    server = app.listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })

  it.each([
    ['no token', undefined],
    ['a wrong token of another length', 'wrong'],
    ['a wrong token of the same length', 'b'.repeat(TOKEN.length)],
  ])('refuses a request with %s', async (_label, token) => {
    for (const urlPath of ['/api/setting', '/index.html', '/']) {
      const res = await fetch(base + urlPath, { headers: token === undefined ? {} : { [DESKTOP_TOKEN_HEADER]: token } })
      expect(res.status).toBe(403)
    }
  })

  it('lets requests with the right token through, static files included', async () => {
    const api = await fetch(`${base}/api/setting`, { headers: { [DESKTOP_TOKEN_HEADER]: TOKEN } })
    expect(api.status).toBe(200)
    const page = await fetch(`${base}/index.html`, { headers: { [DESKTOP_TOKEN_HEADER]: TOKEN } })
    expect(await page.text()).toBe('<p>app</p>')
  })
})
