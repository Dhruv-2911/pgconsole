import { app, dialog, ipcMain, shell, type BrowserWindow, type IpcMainInvokeEvent, type UtilityProcess } from 'electron'
import { randomBytes } from 'crypto'
import path from 'path'
import { APP_ORIGIN } from './app-protocol'
import { EXPORT_CHOOSE_CHANNEL, EXPORT_SHOW_CHANNEL } from './export-channels'
import { navigationDecision } from './navigation'

// Exports to a file (SPEC-data-export.md): the page asks for a file, this process shows the
// Save dialog and gives the backend the chosen path under a one-time token. The page only
// ever gets the token and the file name.

const FILE_TYPES: Record<string, { name: string; extension: string }> = {
  csv: { name: 'CSV', extension: 'csv' },
  tsv: { name: 'TSV', extension: 'tsv' },
  json: { name: 'JSON', extension: 'json' },
  markdown: { name: 'Markdown', extension: 'md' },
  xlsx: { name: 'Excel', extension: 'xlsx' },
  sql: { name: 'SQL', extension: 'sql' },
}
const BACKEND_ANSWER_TIMEOUT_MS = 5_000

interface Options {
  window: () => BrowserWindow | undefined
  backend: () => UtilityProcess | undefined
}

export function registerExportFiles({ window, backend }: Options): void {
  // token → path, for Show in Folder
  const chosen = new Map<string, string>()

  ipcMain.handle(EXPORT_CHOOSE_CHANNEL, async (event, request: unknown) => {
    const win = window()
    if (!win || !fromAppPage(event, win)) throw new Error('Only the pgconsole window can export')
    const { format, defaultName } = (request ?? {}) as { format?: unknown; defaultName?: unknown }
    const type = typeof format === 'string' ? FILE_TYPES[format] : undefined
    if (!type) throw new Error(`Unknown export format: ${String(format)}`)
    const name = typeof defaultName === 'string' ? path.basename(defaultName) : ''
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: 'Export',
      defaultPath: path.join(app.getPath('downloads'), name || `export.${type.extension}`),
      filters: [{ name: type.name, extensions: [type.extension] }],
      properties: ['showOverwriteConfirmation', 'createDirectory'],
    })
    if (canceled || !filePath) return null
    const child = backend()
    if (!child) throw new Error("pgconsole's backend isn't running")
    const token = randomBytes(32).toString('base64url')
    await giveToBackend(child, 'export-file', token, filePath)
    chosen.set(token, filePath)
    return { token, fileName: path.basename(filePath) }
  })

  ipcMain.handle(EXPORT_SHOW_CHANNEL, (event, token: unknown) => {
    const win = window()
    if (!win || !fromAppPage(event, win)) throw new Error('Only the pgconsole window can show exports')
    const filePath = typeof token === 'string' ? chosen.get(token) : undefined
    if (filePath) shell.showItemInFolder(filePath)
  })
}

// The app window's own page: not another window, not a frame inside it.
export function fromAppPage(event: IpcMainInvokeEvent, win: BrowserWindow): boolean {
  const frame = event.senderFrame
  return event.sender === win.webContents && frame !== null && frame === win.webContents.mainFrame &&
    navigationDecision(frame.url, APP_ORIGIN) === 'app'
}

// Resolves once the backend has the file, so an export or import with the token can start at once.
export function giveToBackend(child: UtilityProcess, type: 'export-file' | 'import-file' | 'sql-file', token: string, filePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const answered = (message: { type?: string; token?: string }) => {
      if (message?.type !== `${type}-added` || message.token !== token) return
      clearTimeout(timer)
      child.off('message', answered)
      resolve()
    }
    const timer = setTimeout(() => {
      child.off('message', answered)
      reject(new Error("pgconsole's backend didn't answer; try again"))
    }, BACKEND_ANSWER_TIMEOUT_MS)
    child.on('message', answered)
    child.postMessage({ type, token, path: filePath })
  })
}
