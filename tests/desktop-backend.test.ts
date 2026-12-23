import http from 'http'
import os from 'os'
import path from 'path'
import { EventEmitter } from 'events'
import { mkdtemp, writeFile } from 'fs/promises'
import type { AddressInfo } from 'net'
import express from 'express'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { Code, ConnectError, type HandlerContext } from '@connectrpc/connect'
import { RunSqlFileRequest } from '../src/gen/query_pb'
// server/connect.ts registers the services as it loads, and query-service imports it: load it first.
import '../server/connect'
import { queryServiceHandlers } from '../server/services/query-service'
import { loadConfigFromString } from '../server/lib/config'
import { parseArgs, selectStartupMode } from '../server/lib/settings/startup'
import { waitForInit, postReady, parseChosenFile, acceptChosenFiles, type ParentPort } from '../server/lib/settings/desktop'
import { createExportFileRegistry, setImportFileRegistry, setSqlFileRegistry } from '../server/lib/export-file'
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

  it("returns the app's own pg_dump when the init message names one, and none otherwise", async () => {
    const pgDump = path.resolve('/opt/pgconsole/resources/pg/bin/pg_dump.exe')
    const port = new FakeParentPort()
    const init = waitForInit(port, 1000)
    port.send({ type: 'init', dataKey: KEY.toString('base64'), token: TOKEN, pgDump })
    expect((await init).pgDump).toBe(pgDump)

    const without = new FakeParentPort()
    const plain = waitForInit(without, 1000)
    without.send({ type: 'init', dataKey: KEY.toString('base64'), token: TOKEN })
    expect((await plain).pgDump).toBeUndefined()
  })

  it.each([
    ['a relative path', 'pg/bin/pg_dump.exe'],
    ['an empty path', ''],
    ['a path that is not a string', 42],
  ])('rejects a pg_dump given as %s', async (_label, pgDump) => {
    const port = new FakeParentPort()
    const init = waitForInit(port, 1000)
    port.send({ type: 'init', dataKey: KEY.toString('base64'), token: TOKEN, pgDump })
    await expect(init).rejects.toThrow('The desktop app sent an invalid init message')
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

describe('export files from the desktop app', () => {
  const FILE_TOKEN = 'b'.repeat(43)
  const FILE = path.resolve('/home/me/Downloads/public_orders_2026-12-22.csv')

  it('parses a file chosen in the Save dialog', () => {
    expect(parseChosenFile({ type: 'export-file', token: FILE_TOKEN, path: FILE }, 'export-file')).toEqual({ token: FILE_TOKEN, path: FILE })
  })

  it.each([
    ['a relative path', { type: 'export-file', token: FILE_TOKEN, path: 'Downloads/orders.csv' }],
    ['a short token', { type: 'export-file', token: 'short', path: FILE }],
    ['another message type', { type: 'init', token: FILE_TOKEN, path: FILE }],
    ['a missing token', { type: 'export-file', path: FILE }],
    ['a missing path', { type: 'export-file', token: FILE_TOKEN }],
    ['a path that is not a string', { type: 'export-file', token: FILE_TOKEN, path: 42 }],
    ['a value that is not an object', 'export-file'],
  ])('refuses %s', (_label, message) => {
    expect(parseChosenFile(message, 'export-file')).toBeUndefined()
  })

  it('adds each chosen file to the registry, then tells the app', () => {
    const port = new FakeParentPort()
    const registry = createExportFileRegistry()
    acceptChosenFiles(port, 'export-file', registry)

    port.send({ type: 'export-file', token: FILE_TOKEN, path: FILE })

    expect(port.posted).toEqual([{ type: 'export-file-added', token: FILE_TOKEN }])
    expect(registry.take(FILE_TOKEN)).toBe(FILE)
  })

  it('ignores an invalid message, and answers nothing', () => {
    const port = new FakeParentPort()
    const registry = createExportFileRegistry()
    acceptChosenFiles(port, 'export-file', registry)

    port.send({ type: 'export-file', token: FILE_TOKEN, path: 'relative.csv' })

    expect(port.posted).toEqual([])
    expect(registry.take(FILE_TOKEN)).toBeUndefined()
  })

  it('parses a file chosen in the Open dialog as an import-file message, refused like the export\'s', () => {
    expect(parseChosenFile({ type: 'import-file', token: FILE_TOKEN, path: FILE }, 'import-file')).toEqual({ token: FILE_TOKEN, path: FILE })
    expect(parseChosenFile({ type: 'import-file', token: FILE_TOKEN, path: 'orders.csv' }, 'import-file')).toBeUndefined()
    expect(parseChosenFile({ type: 'import-file', token: 'short', path: FILE }, 'import-file')).toBeUndefined()
    expect(parseChosenFile({ type: 'import-file', token: FILE_TOKEN, path: FILE }, 'export-file')).toBeUndefined()
  })

  it('sends each kind of file to its own registry only, and acknowledges it in kind', () => {
    const port = new FakeParentPort()
    const exports = createExportFileRegistry()
    const imports = createExportFileRegistry()
    acceptChosenFiles(port, 'export-file', exports)
    acceptChosenFiles(port, 'import-file', imports)

    port.send({ type: 'import-file', token: FILE_TOKEN, path: FILE })

    expect(port.posted).toEqual([{ type: 'import-file-added', token: FILE_TOKEN }])
    expect(exports.peek(FILE_TOKEN)).toBeUndefined()
    expect(imports.peek(FILE_TOKEN)).toBe(FILE)
  })
})

describe('SQL files to run, from the desktop app', () => {
  const FILE_TOKEN = 'c'.repeat(43)
  const FILE = path.resolve('/home/me/Documents/orders.sql')

  it("parses a file chosen in Run SQL File's Open dialog, refused like the others", () => {
    expect(parseChosenFile({ type: 'sql-file', token: FILE_TOKEN, path: FILE }, 'sql-file')).toEqual({ token: FILE_TOKEN, path: FILE })
    expect(parseChosenFile({ type: 'sql-file', token: FILE_TOKEN, path: 'orders.sql' }, 'sql-file')).toBeUndefined()
    expect(parseChosenFile({ type: 'sql-file', token: 'short', path: FILE }, 'sql-file')).toBeUndefined()
    expect(parseChosenFile({ type: 'sql-file', token: FILE_TOKEN, path: FILE }, 'import-file')).toBeUndefined()
  })

  it('sends sql-file messages to their own registry only, and acknowledges them in kind', () => {
    const port = new FakeParentPort()
    const exports = createExportFileRegistry()
    const imports = createExportFileRegistry()
    const runs = createExportFileRegistry()
    acceptChosenFiles(port, 'export-file', exports)
    acceptChosenFiles(port, 'import-file', imports)
    acceptChosenFiles(port, 'sql-file', runs)

    port.send({ type: 'sql-file', token: FILE_TOKEN, path: FILE })

    expect(port.posted).toEqual([{ type: 'sql-file-added', token: FILE_TOKEN }])
    expect(exports.peek(FILE_TOKEN)).toBeUndefined()
    expect(imports.peek(FILE_TOKEN)).toBeUndefined()
    expect(runs.peek(FILE_TOKEN)).toBe(FILE)
  })

  it("doesn't run a file chosen for an import", async () => {
    await loadConfigFromString(`
[[connections]]
id = "pg"
name = "Nowhere"
host = "127.0.0.1"
port = 1
database = "postgres"
username = "postgres"
lazy = true
`)
    const port = new FakeParentPort()
    const imports = createExportFileRegistry()
    const runs = createExportFileRegistry()
    acceptChosenFiles(port, 'import-file', imports)
    acceptChosenFiles(port, 'sql-file', runs)
    setImportFileRegistry(imports)
    setSqlFileRegistry(runs)
    try {
      port.send({ type: 'import-file', token: FILE_TOKEN, path: FILE })
      const context = { values: new Map([['user', { email: 'guest', name: 'Guest' }]]), signal: new AbortController().signal } as unknown as HandlerContext
      const stream = queryServiceHandlers.runSqlFile!(new RunSqlFileRequest({ connectionId: 'pg', fileToken: FILE_TOKEN, mode: 'transaction' }), context)
      const err = await (async () => {
        try {
          for await (const response of stream) expect(response).toBeUndefined() // nothing runs
        } catch (e) {
          return ConnectError.from(e)
        }
      })()
      expect(err?.code).toBe(Code.NotFound)
      expect(imports.peek(FILE_TOKEN)).toBe(FILE)
    } finally {
      setImportFileRegistry(undefined)
      setSqlFileRegistry(undefined)
    }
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
