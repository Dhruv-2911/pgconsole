import { app, dialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent, type UtilityProcess } from 'electron'
import { randomBytes } from 'crypto'
import { stat } from 'fs/promises'
import path from 'path'
import { SQL_FILE_CHOOSE_CHANNEL, SQL_FILE_OPEN_CHANNEL, SQL_FILE_SAVE_AS_CHANNEL, SQL_FILE_SAVE_CHANNEL } from './export-channels'
import { fromAppPage, giveToBackend } from './export-file'
import { ChosenFiles, sqlFileActions } from './sql-file-io'

// Editor files (SPEC-sql-files.md): File → Open…, Save and Save As… for the page's query tabs.
// The dialogs are shown here; reading and writing is in sql-file-io.ts. The page gets a file's
// path and text, and can only write back to files chosen in these dialogs.
// File → Run SQL File… gives the backend the chosen file under a token, as an import does: the
// page gets only the token, the name and the size.

const FILTERS = [
  { name: 'SQL', extensions: ['sql'] },
  { name: 'All files', extensions: ['*'] },
]

interface Options {
  window: () => BrowserWindow | undefined
  backend: () => UtilityProcess | undefined
  dataDir: string
}

export async function registerSqlFiles({ window, backend, dataDir }: Options): Promise<void> {
  const chosen = await ChosenFiles.load(path.join(dataDir, 'sql-files.json'))
  // The window, checked by each handler before any dialog is shown.
  const appWindow = (event: IpcMainInvokeEvent) => {
    const win = window()
    if (!win || !fromAppPage(event, win)) throw new Error('Only the pgconsole window can open and save files')
    return win
  }
  const actionsFor = (win: BrowserWindow) => sqlFileActions({
    chosen,
    defaultFolder: () => app.getPath('documents'),
    dialogs: {
      async open() {
        const { canceled, filePaths } = await dialog.showOpenDialog(win, { title: 'Open', filters: FILTERS, properties: ['openFile'] })
        return canceled ? null : filePaths[0] ?? null
      },
      async saveAs(defaultPath) {
        const { canceled, filePath } = await dialog.showSaveDialog(win, {
          title: 'Save As',
          defaultPath,
          filters: FILTERS,
          properties: ['showOverwriteConfirmation', 'createDirectory'],
        })
        return canceled ? null : filePath || null
      },
      async confirmOverwrite(name) {
        const { response } = await dialog.showMessageBox(win, {
          type: 'warning',
          title: 'Save',
          message: `${name} changed on disk`,
          detail: 'It changed after you opened or last saved it here. Overwrite it with your text?',
          buttons: ['Overwrite', 'Save As…', 'Cancel'],
          defaultId: 2,
          cancelId: 2,
          noLink: true,
        })
        return (['overwrite', 'save-as', 'cancel'] as const)[response] ?? 'cancel'
      },
    },
  })

  ipcMain.handle(SQL_FILE_OPEN_CHANNEL, (event) => actionsFor(appWindow(event)).open())
  ipcMain.handle(SQL_FILE_SAVE_CHANNEL, (event, file: unknown, text: unknown) => actionsFor(appWindow(event)).save(file, text))
  ipcMain.handle(SQL_FILE_SAVE_AS_CHANNEL, (event, suggestedName: unknown, text: unknown, file: unknown) =>
    actionsFor(appWindow(event)).saveAs(suggestedName, text, file ?? undefined))

  ipcMain.handle(SQL_FILE_CHOOSE_CHANNEL, async (event) => {
    const win = appWindow(event)
    const { canceled, filePaths } = await dialog.showOpenDialog(win, { title: 'Run SQL File', filters: FILTERS, properties: ['openFile'] })
    const filePath = filePaths[0]
    if (canceled || !filePath) return null
    const { size } = await stat(filePath)
    const child = backend()
    if (!child) throw new Error("pgconsole's backend isn't running")
    const token = randomBytes(32).toString('base64url')
    await giveToBackend(child, 'sql-file', token, filePath)
    return { token, fileName: path.basename(filePath), size }
  })
}
