import type { ExportFormat } from './export/formats'
import type { ThemeSetting } from './theme'

// What the desktop app's preload (desktop/preload.ts) adds to the page. In a browser,
// window.pgconsoleDesktop is undefined.
export interface PgconsoleDesktop {
  // Runs the callback when File → Settings… (Ctrl+,) is chosen; returns an unsubscribe.
  onOpenSettings(callback: () => void): () => void
  // Shows the Save dialog; the token names the chosen file to ExportToFile. Null: cancelled.
  chooseExportFile(options: { defaultName: string; format: ExportFormat }): Promise<{ token: string; fileName: string } | null>
  // Shows a chosen file in the system's file manager.
  showInFolder(token: string): Promise<void>
  // Shows the Open dialog; the token names the chosen file to PreviewImportFile and
  // ImportFromFile. Null: cancelled.
  chooseImportFile(): Promise<{ token: string; fileName: string } | null>
  // Tells the app the page's theme, for View → Theme and the native menus and dialogs.
  setTheme(theme: ThemeSetting): void
  // Runs the callback when a theme is chosen from View → Theme; returns an unsubscribe.
  onThemeChange(callback: (theme: ThemeSetting) => void): () => void
}

declare global {
  interface Window {
    pgconsoleDesktop?: PgconsoleDesktop
  }
}
