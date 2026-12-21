import { app, BrowserWindow, dialog, safeStorage, session } from 'electron'
import { randomBytes } from 'crypto'
import { mkdir } from 'fs/promises'
import path from 'path'
import { APP_DIR_NAME } from '../server/lib/settings/data-dir'
import { DESKTOP_TOKEN_HEADER } from '../server/lib/settings/token-gate'
import { startBackend, type Backend } from './backend'
import { loadDataKey, type OsEncryption } from './data-key'

// Settings, the key and Chromium's profile all live here. Tests point it at a temp folder.
const dataDir = process.env.PGCONSOLE_DESKTOP_DATA_DIR || path.join(app.getPath('appData'), APP_DIR_NAME)
app.setPath('userData', dataDir)
const logFile = path.join(dataDir, 'logs', 'backend.log')

let backend: Backend | undefined

// Without a keyring, Linux "encrypts" with a hard-coded password (basic_text): no protection.
const osEncryption: OsEncryption = {
  available: async () =>
    (await safeStorage.isAsyncEncryptionAvailable()) &&
    (process.platform !== 'linux' || !['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend())),
  encrypt: (plain) => safeStorage.encryptStringAsync(plain),
  decrypt: (data) => safeStorage.decryptStringAsync(data),
}

async function start(): Promise<void> {
  await app.whenReady()
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const token = randomBytes(32).toString('base64url')
  const { key, warnings } = await loadDataKey(dataDir, osEncryption)
  backend = await startBackend({
    serverPath: path.join(app.getAppPath(), 'dist', 'server.mjs'),
    dataDir,
    dataKey: key,
    token,
    logFile,
    notes: warnings,
  })

  // Every request the window makes to the backend carries the launch's token.
  const origin = backend.origin
  session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
    const requestHeaders = details.url.startsWith(`${origin}/`) ? { ...details.requestHeaders, [DESKTOP_TOKEN_HEADER]: token } : details.requestHeaders
    callback({ requestHeaders })
  })

  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 960,
    minHeight: 600,
    show: false,
    title: 'pgconsole',
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  })
  win.once('ready-to-show', () => win.show())
  await win.loadURL(origin)
}

app.on('window-all-closed', () => app.quit())
app.on('will-quit', () => backend?.child.kill())

start().catch((err: Error) => {
  dialog.showErrorBox("pgconsole couldn't start", `${err.message}\n\nDetails are in ${logFile}`)
  app.quit()
})
