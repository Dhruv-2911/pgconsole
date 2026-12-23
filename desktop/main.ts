import { app, dialog, ipcMain, Menu, nativeTheme, net, protocol, safeStorage, shell, type BrowserWindow, type MessageBoxOptions } from 'electron'
import { randomBytes } from 'crypto'
import { existsSync } from 'fs'
import { mkdir } from 'fs/promises'
import path from 'path'
import { APP_DIR_NAME } from '../server/lib/settings/data-dir'
import { THEME_SETTINGS, type ThemeSetting } from '../src/lib/theme'
import { APP_ORIGIN, APP_SCHEME, forwardToBackend } from './app-protocol'
import { startBackend, type Backend } from './backend'
import { loadDataKey, type OsEncryption } from './data-key'
import { fromAppPage, registerExportFiles } from './export-file'
import { registerImportFiles } from './import-file'
import {
  MENU_COMMAND_CHANNEL,
  menuTemplate,
  OPEN_SETTINGS_CHANNEL,
  SET_DATABASE_OPEN_CHANNEL,
  SET_THEME_CHANNEL,
  THEME_CHANGED_CHANNEL,
} from './menu'
import { registerSqlFiles } from './sql-files'
import { loadTheme, saveTheme } from './theme'
import { createUpdater } from './updater'
import { createMainWindow, restrictPermissions } from './window'

// Settings, the key and Chromium's profile all live here. Tests point it at a temp folder.
const dataDir = process.env.PGCONSOLE_DESKTOP_DATA_DIR || path.join(app.getPath('appData'), APP_DIR_NAME)
app.setPath('userData', dataDir)
const logFile = path.join(dataDir, 'logs', 'backend.log')
const logsDir = path.dirname(logFile)
const DOCS_URL = 'https://docs.pgconsole.com'
// The Windows installer ships pg_dump and its DLLs as resources\pg (SPEC-sql-files.md); on
// Linux the backend finds an installed one.
const bundledPgDump = path.join(process.resourcesPath, 'pg', 'bin', 'pg_dump.exe')
const QUIT_TIMEOUT_MS = 3_000

// The window's origin, registered before the app is ready: standard (relative URLs and
// localStorage work), secure (the clipboard API works) and reachable with fetch (ConnectRPC).
protocol.registerSchemesAsPrivileged([{ scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } }])

let backend: Backend | undefined
let mainWindow: BrowserWindow | undefined
// Set when quitting starts. A startup step the quit cuts short (the page load, the backend)
// then fails, and that's no error to show.
let quitting = false

// Without a keyring, Linux "encrypts" with a hard-coded password (basic_text): no protection.
const osEncryption: OsEncryption = {
  available: async () =>
    (await safeStorage.isAsyncEncryptionAvailable()) &&
    (process.platform !== 'linux' || !['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend())),
  encrypt: (plain) => safeStorage.encryptStringAsync(plain),
  decrypt: (data) => safeStorage.decryptStringAsync(data),
}

function showMessage(options: MessageBoxOptions) {
  return mainWindow ? dialog.showMessageBox(mainWindow, options) : dialog.showMessageBox(options)
}

function showAbout(): void {
  void showMessage({
    type: 'info',
    title: 'About pgconsole',
    message: `pgconsole ${app.getVersion()}`,
    detail: `Electron ${process.versions.electron}\nChromium ${process.versions.chrome}\nNode ${process.versions.node}`,
  })
}

// Backend errors name the log file themselves; the data key's errors explain themselves.
function fail(err: Error): void {
  if (!quitting) dialog.showErrorBox("pgconsole couldn't start", err.message)
  app.quit()
}

// Forks a backend with a new token. If it later exits on its own, the user picks what's next.
async function launchBackend(dataKey: Buffer, notes: string[]): Promise<void> {
  const started = await startBackend({
    serverPath: path.join(app.getAppPath(), 'dist', 'server.mjs'),
    dataDir,
    dataKey,
    token: randomBytes(32).toString('base64url'),
    logFile,
    notes,
    pgDump: process.platform === 'win32' && existsSync(bundledPgDump) ? bundledPgDump : undefined,
  })
  backend = started
  started.child.once('exit', (code) => {
    if (backend !== started) return // stopped on purpose, by quit
    backend = undefined
    backendStopped(dataKey, code).catch(fail)
  })
}

async function backendStopped(dataKey: Buffer, code: number): Promise<void> {
  for (;;) {
    const { response } = await showMessage({
      type: 'error',
      title: 'pgconsole',
      message: "pgconsole's backend stopped",
      detail: `It exited with code ${code}. Details are in ${logFile}.`,
      buttons: ['Restart', 'Open Logs Folder', 'Quit'],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    })
    if (response === 1) {
      await shell.openPath(logsDir)
      continue
    }
    if (response === 2) return app.quit()
    // The window's origin stays app://pgconsole, so a reload keeps the editor tabs.
    await launchBackend(dataKey, [])
    mainWindow?.reload()
    return
  }
}

async function start(): Promise<void> {
  await app.whenReady()
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const { key, warnings } = await loadDataKey(dataDir, osEncryption)
  await launchBackend(key, warnings)
  // The page talks only to app://pgconsole; the port and token stay in this process.
  protocol.handle(APP_SCHEME, (request) => forwardToBackend(request, backend, (url, init) => net.fetch(url, init)))

  restrictPermissions()
  registerExportFiles({ window: () => mainWindow, backend: () => backend?.child })
  registerImportFiles({ window: () => mainWindow, backend: () => backend?.child })
  await registerSqlFiles({ window: () => mainWindow, backend: () => backend?.child, dataDir })
  const updater = await createUpdater({ dataDir, logsDir, window: () => mainWindow })

  // View → Theme. The native menus, dialogs and title bar follow nativeTheme, and so does the
  // page's prefers-color-scheme (its System setting).
  const themeFile = path.join(dataDir, 'theme.json')
  let theme = await loadTheme(themeFile)
  nativeTheme.themeSource = theme
  // The page says when a database is open (the file items need one); a new page load has none yet.
  let databaseOpen = false
  const setMenu = () => Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate({
    openSettings: () => mainWindow?.webContents.send(OPEN_SETTINGS_CHANNEL),
    openDocs: () => void shell.openExternal(DOCS_URL),
    openLogsFolder: () => void shell.openPath(logsDir),
    showAbout,
    checkForUpdates: () => updater.checkNow(),
    setCheckAtStartup: (on) => updater.setCheckAtStartup(on),
    setTheme: (next) => setTheme(next, true),
    sendCommand: (command) => mainWindow?.webContents.send(MENU_COMMAND_CHANNEL, command),
  }, app.isPackaged, { canUpdate: updater.canUpdate, checkAtStartup: updater.checkAtStartup }, theme, databaseOpen)))
  const setDatabaseOpen = (open: boolean) => {
    if (open === databaseOpen) return
    databaseOpen = open
    setMenu()
  }
  // From the menu, the page is told; from the page (its setting at startup, or a change), the menu is.
  const setTheme = (next: ThemeSetting, fromMenu: boolean) => {
    if (next === theme) return
    theme = next
    nativeTheme.themeSource = next
    saveTheme(themeFile, next)
    setMenu()
    if (fromMenu) mainWindow?.webContents.send(THEME_CHANGED_CHANNEL, next)
  }
  ipcMain.on(SET_THEME_CHANNEL, (event, next: unknown) => {
    if (mainWindow && fromAppPage(event, mainWindow) && THEME_SETTINGS.includes(next as ThemeSetting)) {
      setTheme(next as ThemeSetting, false)
    }
  })
  ipcMain.on(SET_DATABASE_OPEN_CHANNEL, (event, open: unknown) => {
    if (mainWindow && fromAppPage(event, mainWindow) && typeof open === 'boolean') setDatabaseOpen(open)
  })
  setMenu()
  mainWindow = await createMainWindow(APP_ORIGIN, path.join(dataDir, 'window-state.json'))
  mainWindow.webContents.on('did-navigate', () => setDatabaseOpen(false))
  await mainWindow.loadURL(`${APP_ORIGIN}/`)
  updater.startupCheck()
}

// One copy per data folder: a second launch brings the first window forward and exits.
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  })
  app.on('window-all-closed', () => app.quit())
  app.on('before-quit', () => { quitting = true })
  // Quit waits for the backend: SIGTERM lets it close its connections; after 3 s it's killed.
  app.on('will-quit', (event) => {
    if (!backend) return
    event.preventDefault()
    const { child } = backend
    backend = undefined
    const force = setTimeout(() => child.pid && process.kill(child.pid, 'SIGKILL'), QUIT_TIMEOUT_MS)
    child.once('exit', () => {
      clearTimeout(force)
      app.quit()
    })
    child.kill()
  })

  start().catch(fail)
}
