// Light or dark: System follows the OS (prefers-color-scheme). The page keeps the setting in
// localStorage under THEME_STORAGE_KEY; index.html's inline script reads it before first paint.
// No DOM here: the desktop app's main process uses this file too.
export type ThemeSetting = 'system' | 'light' | 'dark'

export const THEME_SETTINGS: readonly ThemeSetting[] = ['system', 'light', 'dark']

export const THEME_STORAGE_KEY = 'pgconsole-theme'

export function parseThemeSetting(value: unknown): ThemeSetting {
  return value === 'light' || value === 'dark' ? value : 'system'
}

export function isDarkTheme(setting: ThemeSetting, systemDark: boolean): boolean {
  return setting === 'dark' || (setting === 'system' && systemDark)
}
