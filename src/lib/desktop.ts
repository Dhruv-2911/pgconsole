// What the desktop app's preload (desktop/preload.ts) adds to the page. In a browser,
// window.pgconsoleDesktop is undefined.
export interface PgconsoleDesktop {
  // Runs the callback when File → Settings… (Ctrl+,) is chosen; returns an unsubscribe.
  onOpenSettings(callback: () => void): () => void
}

declare global {
  interface Window {
    pgconsoleDesktop?: PgconsoleDesktop
  }
}
