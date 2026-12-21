import os from 'os'
import path from 'path'
import { mkdtemp, readFile, writeFile } from 'fs/promises'
import { describe, it, expect } from 'vitest'
import { navigationDecision } from '../desktop/navigation'
import { restoreWindowState, loadWindowState, saveWindowState, type Bounds } from '../desktop/window-state'

const APP = 'app://pgconsole'

describe('navigationDecision', () => {
  it.each([
    [`${APP}/`, 'app'],
    [`${APP}/settings?connectionId=a%2Fb`, 'app'],
    ['APP://PGCONSOLE/settings', 'app'], // scheme and host are case-insensitive
    ['app://other/', 'deny'], // the same scheme, another host
    ['https://docs.pgconsole.com/configuration/config', 'external'],
    ['http://example.com/', 'external'],
    ['http://127.0.0.1:41234/', 'external'], // the backend itself is not the app's origin
    ['file:///etc/passwd', 'deny'],
    ['javascript:alert(1)', 'deny'],
    ['data:text/html,<p>x</p>', 'deny'],
    ['mailto:someone@example.com', 'deny'],
    ['chrome://settings', 'deny'],
    ['not a url', 'deny'],
  ])('%s → %s', (url, expected) => {
    expect(navigationDecision(url, APP)).toBe(expected)
  })
})

describe('restoreWindowState', () => {
  const laptop: Bounds = { x: 0, y: 0, width: 1920, height: 1050 }
  const rightMonitor: Bounds = { x: 1920, y: 0, width: 2560, height: 1410 }

  it('restores saved bounds on a connected display', () => {
    const saved = { bounds: { x: 100, y: 80, width: 1400, height: 900 }, maximized: false }
    expect(restoreWindowState(saved, [laptop])).toEqual(saved)
  })

  it('restores a maximized window on a second display', () => {
    const saved = { bounds: { x: 2000, y: 50, width: 1600, height: 1000 }, maximized: true }
    expect(restoreWindowState(saved, [laptop, rightMonitor])).toEqual(saved)
  })

  it('ignores bounds on a display that is no longer connected', () => {
    const saved = { bounds: { x: 2000, y: 50, width: 1600, height: 1000 }, maximized: false }
    expect(restoreWindowState(saved, [laptop])).toBeUndefined()
  })

  it('ignores a window that only overlaps a display by a sliver', () => {
    const saved = { bounds: { x: 1880, y: 100, width: 1200, height: 800 }, maximized: false }
    expect(restoreWindowState(saved, [laptop])).toBeUndefined()
  })

  it('raises sizes below the minimum', () => {
    const saved = { bounds: { x: 10, y: 10, width: 300, height: 200 }, maximized: false }
    expect(restoreWindowState(saved, [laptop])?.bounds).toEqual({ x: 10, y: 10, width: 960, height: 600 })
  })

  it.each([
    ['nothing', undefined],
    ['a string', 'big'],
    ['missing bounds', { maximized: true }],
    ['a non-numeric width', { bounds: { x: 0, y: 0, width: 'wide', height: 800 }, maximized: false }],
    ['an infinite position', { bounds: { x: Infinity, y: 0, width: 1280, height: 800 }, maximized: false }],
  ])('ignores %s', (_label, saved) => {
    expect(restoreWindowState(saved, [laptop])).toBeUndefined()
  })
})

describe('window-state.json', () => {
  it('round-trips through the file and treats a corrupt file as absent', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'pgc-winstate-'))
    const file = path.join(dir, 'window-state.json')
    const workAreas = [{ x: 0, y: 0, width: 1920, height: 1050 }]
    expect(await loadWindowState(file, workAreas)).toBeUndefined()

    const state = { bounds: { x: 50, y: 40, width: 1300, height: 820 }, maximized: true }
    saveWindowState(file, state)
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(state)
    expect(await loadWindowState(file, workAreas)).toEqual(state)

    await writeFile(file, '{ not json')
    expect(await loadWindowState(file, workAreas)).toBeUndefined()
  })
})
