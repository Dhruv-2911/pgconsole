import type { MenuItemConstructorOptions } from 'electron'

// File → Settings… tells the page to open Settings over this channel (see preload.ts).
export const OPEN_SETTINGS_CHANNEL = 'pgconsole:open-settings'

export interface MenuActions {
  openSettings(): void
  openDocs(): void
  openLogsFolder(): void
  showAbout(): void
}

// The app's native menus. The only shortcuts added here are Ctrl+, and Ctrl+= : the roles
// bring their usual ones, and none of them touch the editor's Ctrl+Enter, Ctrl+Space or Alt+Esc.
export function menuTemplate(actions: MenuActions, isPackaged: boolean): MenuItemConstructorOptions[] {
  return [
    {
      label: '&File',
      submenu: [
        { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: () => actions.openSettings() },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: '&Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { type: 'separator' },
        { role: 'selectAll' },
      ],
    },
    {
      label: '&View',
      submenu: [
        { role: 'reload' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        // Zoom In's own shortcut is Ctrl+Plus (Ctrl+Shift+= on a US keyboard); browsers also take Ctrl+=.
        { role: 'zoomIn', accelerator: 'CmdOrCtrl+=', visible: false },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        // Developer tools only when running from source, never in the packaged app.
        ...(isPackaged ? [] : [{ type: 'separator' as const }, { role: 'toggleDevTools' as const }]),
      ],
    },
    {
      label: '&Help',
      submenu: [
        { label: 'Documentation', click: () => actions.openDocs() },
        { label: 'Open Logs Folder', click: () => actions.openLogsFolder() },
        { type: 'separator' },
        { label: 'About pgconsole', click: () => actions.showAbout() },
      ],
    },
  ]
}
