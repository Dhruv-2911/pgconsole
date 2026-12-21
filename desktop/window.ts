import { BrowserWindow, screen, session, shell } from 'electron'
import path from 'path'
import { navigationDecision } from './navigation'
import { loadWindowState, saveWindowState, MIN_SIZE } from './window-state'

const DEFAULT_SIZE = { width: 1280, height: 800 }

// The app window: sandboxed, locked to the backend's origin, at its saved size and place.
export async function createMainWindow(appOrigin: string, stateFile: string): Promise<BrowserWindow> {
  const saved = await loadWindowState(stateFile, screen.getAllDisplays().map((display) => display.workArea))
  const win = new BrowserWindow({
    ...(saved?.bounds ?? DEFAULT_SIZE),
    minWidth: MIN_SIZE.width,
    minHeight: MIN_SIZE.height,
    show: false,
    title: 'pgconsole',
    // main.ts and preload.ts are both bundled into dist/desktop/.
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  })
  win.once('ready-to-show', () => {
    if (saved?.maximized) win.maximize()
    win.show()
  })
  win.on('close', () => saveWindowState(stateFile, { bounds: win.getNormalBounds(), maximized: win.isMaximized() }))

  // Other web pages open in the OS browser; nothing else (file:, new windows) opens at all.
  win.webContents.on('will-navigate', (event, url) => {
    const decision = navigationDecision(url, appOrigin)
    if (decision === 'app') return
    event.preventDefault()
    if (decision === 'external') void shell.openExternal(url)
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (navigationDecision(url, appOrigin) === 'external') void shell.openExternal(url)
    return { action: 'deny' }
  })
  return win
}

// Copy buttons need clipboard writes; camera, notifications, location and the rest are refused.
export function restrictPermissions(): void {
  const allowed = new Set(['clipboard-sanitized-write'])
  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => callback(allowed.has(permission)))
  session.defaultSession.setPermissionCheckHandler((_webContents, permission) => allowed.has(permission))
}
