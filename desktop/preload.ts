import { contextBridge, ipcRenderer } from 'electron'
import type { MenuCommand, PgconsoleDesktop } from '../src/lib/desktop'
import type { ThemeSetting } from '../src/lib/theme'
import {
  EXPORT_CHOOSE_CHANNEL,
  EXPORT_SHOW_CHANNEL,
  IMPORT_CHOOSE_CHANNEL,
  SQL_FILE_CHOOSE_CHANNEL,
  SQL_FILE_OPEN_CHANNEL,
  SQL_FILE_SAVE_AS_CHANNEL,
  SQL_FILE_SAVE_CHANNEL,
} from './export-channels'
import {
  MENU_COMMAND_CHANNEL,
  OPEN_SETTINGS_CHANNEL,
  SET_DATABASE_OPEN_CHANNEL,
  SET_THEME_CHANNEL,
  THEME_CHANGED_CHANNEL,
} from './menu'

// The page's only ways into Electron: events from the menus (File → Settings…, the file
// items, View → Theme), the export, import, editor file and Run SQL File calls, its theme and
// whether a database is open. The IPC event itself (which carries the
// sender) never reaches the page.
const desktop: PgconsoleDesktop = {
  onOpenSettings(callback) {
    const listener = () => callback()
    ipcRenderer.on(OPEN_SETTINGS_CHANNEL, listener)
    return () => {
      ipcRenderer.removeListener(OPEN_SETTINGS_CHANNEL, listener)
    }
  },
  onMenuCommand(callback) {
    const listener = (_event: unknown, command: MenuCommand) => callback(command)
    ipcRenderer.on(MENU_COMMAND_CHANNEL, listener)
    return () => {
      ipcRenderer.removeListener(MENU_COMMAND_CHANNEL, listener)
    }
  },
  setDatabaseOpen(open) {
    ipcRenderer.send(SET_DATABASE_OPEN_CHANNEL, open)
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
  chooseSqlFile() {
    return ipcRenderer.invoke(SQL_FILE_CHOOSE_CHANNEL)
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
