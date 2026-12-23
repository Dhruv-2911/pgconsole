import type { MenuItemConstructorOptions } from 'electron'
import type { ThemeSetting } from '../src/lib/theme'

// File → Settings… tells the page to open Settings over this channel (see preload.ts).
export const OPEN_SETTINGS_CHANNEL = 'pgconsole:open-settings'
// View → Theme tells the page its choice over this channel; the page tells this process its
// setting over the other.
export const THEME_CHANGED_CHANNEL = 'pgconsole:theme-changed'
export const SET_THEME_CHANNEL = 'pgconsole:set-theme'

const THEME_ITEMS: { label: string; theme: ThemeSetting }[] = [
  { label: 'System', theme: 'system' },
  { label: 'Light', theme: 'light' },
  { label: 'Dark', theme: 'dark' },
]

export interface MenuActions {
  openSettings(): void
  openDocs(): void
  openLogsFolder(): void
  showAbout(): void
  checkForUpdates(): void
  setCheckAtStartup(on: boolean): void
  setTheme(theme: ThemeSetting): void
}

// Whether this copy can update itself (an installed app), and the startup check's setting.
export interface UpdateMenuState {
  canUpdate: boolean
  checkAtStartup: boolean
}

// The app's native menus. The only shortcuts added here are Ctrl+, and Ctrl+= : the roles
// bring their usual ones, and none of them touch the editor's Ctrl+Enter, Ctrl+Space or Alt+Esc.
export function menuTemplate(
  actions: MenuActions,
  isPackaged: boolean,
  updates: UpdateMenuState = { canUpdate: false, checkAtStartup: false },
  theme: ThemeSetting = 'system',
): MenuItemConstructorOptions[] {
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
        {
          label: 'Theme',
          submenu: THEME_ITEMS.map((item) => ({
            label: item.label,
            type: 'radio' as const,
            checked: item.theme === theme,
            click: () => actions.setTheme(item.theme),
          })),
        },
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
        { label: 'Check for Updates…', click: () => actions.checkForUpdates() },
        {
          label: 'Check for Updates at Startup',
          type: 'checkbox',
          checked: updates.checkAtStartup,
          enabled: updates.canUpdate,
          click: (item) => actions.setCheckAtStartup(item.checked),
        },
        { type: 'separator' },
        { label: 'About pgconsole', click: () => actions.showAbout() },
      ],
    },
  ]
}
