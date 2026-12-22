import { dialog, ipcMain, type BrowserWindow, type UtilityProcess } from 'electron'
import { randomBytes } from 'crypto'
import path from 'path'
import { IMPORT_CHOOSE_CHANNEL } from './export-channels'
import { fromAppPage, giveToBackend } from './export-file'

// Imports from a file (SPEC-data-import.md): the page asks for a file, this process shows the
// Open dialog and gives the backend the chosen path under a token, which the preview reads
// any number of times and the import uses up. The page only gets the token and the name.

const FILTERS = [
  { name: 'Data files', extensions: ['csv', 'tsv', 'xlsx', 'json'] },
  { name: 'CSV', extensions: ['csv'] },
  { name: 'TSV', extensions: ['tsv'] },
  { name: 'Excel', extensions: ['xlsx'] },
  { name: 'JSON', extensions: ['json'] },
]

interface Options {
  window: () => BrowserWindow | undefined
  backend: () => UtilityProcess | undefined
}

export function registerImportFiles({ window, backend }: Options): void {
  ipcMain.handle(IMPORT_CHOOSE_CHANNEL, async (event) => {
    const win = window()
    if (!win || !fromAppPage(event, win)) throw new Error('Only the pgconsole window can import')
    const { canceled, filePaths } = await dialog.showOpenDialog(win, { title: 'Import', filters: FILTERS, properties: ['openFile'] })
    const filePath = filePaths[0]
    if (canceled || !filePath) return null
    const child = backend()
    if (!child) throw new Error("pgconsole's backend isn't running")
    const token = randomBytes(32).toString('base64url')
    await giveToBackend(child, 'import-file', token, filePath)
    return { token, fileName: path.basename(filePath) }
  })
}
