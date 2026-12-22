import type { ExportFormat } from './export/formats'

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
}

declare global {
  interface Window {
    pgconsoleDesktop?: PgconsoleDesktop
  }
}
