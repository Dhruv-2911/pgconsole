import { contextBridge, ipcRenderer } from 'electron'
import type { PgconsoleDesktop } from '../src/lib/desktop'
import { OPEN_SETTINGS_CHANNEL } from './menu'

// The page's only way into Electron: one event, from File → Settings…. The IPC event
// itself (which carries the sender) never reaches the page.
const desktop: PgconsoleDesktop = {
  onOpenSettings(callback) {
    const listener = () => callback()
    ipcRenderer.on(OPEN_SETTINGS_CHANNEL, listener)
    return () => {
      ipcRenderer.removeListener(OPEN_SETTINGS_CHANNEL, listener)
    }
  },
}

contextBridge.exposeInMainWorld('pgconsoleDesktop', desktop)
