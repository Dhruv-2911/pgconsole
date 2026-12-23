import { contextBridge, ipcRenderer } from 'electron'
import type { PgconsoleDesktop } from '../src/lib/desktop'
import type { ThemeSetting } from '../src/lib/theme'
import {
  EXPORT_CHOOSE_CHANNEL,
  EXPORT_SHOW_CHANNEL,
  IMPORT_CHOOSE_CHANNEL,
  SQL_FILE_OPEN_CHANNEL,
  SQL_FILE_SAVE_AS_CHANNEL,
  SQL_FILE_SAVE_CHANNEL,
} from './export-channels'
import { OPEN_SETTINGS_CHANNEL, SET_THEME_CHANNEL, THEME_CHANGED_CHANNEL } from './menu'

// The page's only ways into Electron: events from File → Settings… and View → Theme, the
// export, import and editor file calls, and its theme. The IPC event itself (which carries the
// sender) never reaches the page.
const desktop: PgconsoleDesktop = {
  onOpenSettings(callback) {
    const listener = () => callback()
    ipcRenderer.on(OPEN_SETTINGS_CHANNEL, listener)
    return () => {
      ipcRenderer.removeListener(OPEN_SETTINGS_CHANNEL, listener)
    }
  },
  chooseExportFile({ defaultName, format }) {
    return ipcRenderer.invoke(EXPORT_CHOOSE_CHANNEL, { defaultName, format })
  },
  async showInFolder(token) {
    await ipcRenderer.invoke(EXPORT_SHOW_CHANNEL, token)
  },
  chooseImportFile() {
    return ipcRenderer.invoke(IMPORT_CHOOSE_CHANNEL)
  },
  openSqlFile() {
    return ipcRenderer.invoke(SQL_FILE_OPEN_CHANNEL)
  },
  saveSqlFile(file, text) {
    return ipcRenderer.invoke(SQL_FILE_SAVE_CHANNEL, file, text)
  },
  saveSqlFileAs(suggestedName, text, file) {
    return ipcRenderer.invoke(SQL_FILE_SAVE_AS_CHANNEL, suggestedName, text, file)
  },
  setTheme(theme) {
    ipcRenderer.send(SET_THEME_CHANNEL, theme)
  },
  onThemeChange(callback) {
    const listener = (_event: unknown, theme: ThemeSetting) => callback(theme)
    ipcRenderer.on(THEME_CHANGED_CHANNEL, listener)
    return () => {
      ipcRenderer.removeListener(THEME_CHANGED_CHANNEL, listener)
    }
  },
}

contextBridge.exposeInMainWorld('pgconsoleDesktop', desktop)
