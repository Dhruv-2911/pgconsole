import { contextBridge, ipcRenderer } from 'electron'
import type { PgconsoleDesktop } from '../src/lib/desktop'
import { EXPORT_CHOOSE_CHANNEL, EXPORT_SHOW_CHANNEL, IMPORT_CHOOSE_CHANNEL } from './export-channels'
import { OPEN_SETTINGS_CHANNEL } from './menu'

// The page's only ways into Electron: one event, from File → Settings…, and the export and
// import file calls. The IPC event itself (which carries the sender) never reaches the page.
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
}

contextBridge.exposeInMainWorld('pgconsoleDesktop', desktop)
