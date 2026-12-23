import type { ExportFormat } from './export/formats'
import type { ThemeSetting } from './theme'

// A .sql file open in an editor tab. The page gets the text with LF line endings; Save writes
// the file's own line endings and byte-order mark back. mtimeMs and size are the file's when
// it was last opened or saved, to see a change on disk.
export interface SqlFile {
  path: string
  name: string
  eol: 'lf' | 'crlf'
  bom: boolean
  mtimeMs: number
  size: number
}

// A refusal (too big, not UTF-8, not a chosen file, a failed write) to show as it is.
export interface SqlFileError {
  error: string
}

// The menu items the page carries out, sent to it over one channel (see desktop/menu.ts).
export type MenuCommand = 'open-sql-file' | 'save-sql-file' | 'save-sql-file-as' | 'run-sql-file' | 'dump-sql-file' | 'data-migration'

// What the desktop app's preload (desktop/preload.ts) adds to the page. In a browser,
// window.pgconsoleDesktop is undefined.
export interface PgconsoleDesktop {
  // Runs the callback when File → Settings… (Ctrl+,) is chosen; returns an unsubscribe.
  onOpenSettings(callback: () => void): () => void
  // Runs the callback when a menu item the page carries out is chosen (File → Open…, Save…);
  // returns an unsubscribe.
  onMenuCommand(callback: (command: MenuCommand) => void): () => void
  // Tells the app whether a database is open: the File menu's file items are greyed out without one.
  setDatabaseOpen(open: boolean): void
  // Shows the Save dialog; the token names the chosen file to ExportToFile. Null: cancelled.
  chooseExportFile(options: { defaultName: string; format: ExportFormat }): Promise<{ token: string; fileName: string } | null>
  // Shows a chosen file in the system's file manager.
  showInFolder(token: string): Promise<void>
  // Shows the Open dialog; the token names the chosen file to PreviewImportFile and
  // ImportFromFile. Null: cancelled.
  chooseImportFile(): Promise<{ token: string; fileName: string } | null>
  // File → Open…: the Open dialog for .sql files. Null: cancelled.
  openSqlFile(): Promise<{ file: SqlFile; text: string } | SqlFileError | null>
  // File → Save: writes the text to the tab's file (asking first if it changed on disk; the
  // answer may be Save As…, so the file returned can be another). Null: cancelled.
  saveSqlFile(file: SqlFile, text: string): Promise<SqlFile | SqlFileError | null>
  // File → Save As…: the Save dialog; the new file keeps the given file's line endings and
  // BOM (LF without a BOM when there is none). Null: cancelled.
  saveSqlFileAs(suggestedName: string, text: string, file?: SqlFile): Promise<SqlFile | SqlFileError | null>
  // File → Run SQL File…: the Open dialog; the token names the chosen file to RunSqlFile, which
  // uses it up. Null: cancelled.
  chooseSqlFile(): Promise<{ token: string; fileName: string; size: number } | null>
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
