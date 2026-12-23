import { readFile } from 'fs/promises'
import { writeFileSync } from 'fs'
import { parseThemeSetting, type ThemeSetting } from '../src/lib/theme'

// <data>/theme.json keeps View → Theme, so the window, its menus and dialogs open in it
// before the page has loaded. The page keeps its own copy in localStorage and tells this
// process its setting at startup and on every change (useTheme.ts).
export async function loadTheme(file: string): Promise<ThemeSetting> {
  try {
    const saved: unknown = JSON.parse(await readFile(file, 'utf8'))
    return parseThemeSetting((saved as { theme?: unknown } | null)?.theme)
  } catch {
    return 'system' // missing or corrupt
  }
}

export function saveTheme(file: string, theme: ThemeSetting): void {
  writeFileSync(file, JSON.stringify({ theme }), { mode: 0o600 })
}
