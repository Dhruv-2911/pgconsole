import { useSyncExternalStore } from 'react'
import { THEME_SETTINGS, THEME_STORAGE_KEY, isDarkTheme, parseThemeSetting, type ThemeSetting } from '@/lib/theme'

// The page's theme: <html class="dark"> when dark. index.html sets it before first paint;
// startTheme() takes over from there. In the desktop app, View → Theme and the page stay in
// step: the page tells the app its setting at startup and on every change, and takes the
// app's when it's chosen from the menu.

let current: ThemeSetting = 'system'
const listeners = new Set<() => void>()

const systemDark = () => window.matchMedia('(prefers-color-scheme: dark)')

function apply() {
  document.documentElement.classList.toggle('dark', isDarkTheme(current, systemDark().matches))
  listeners.forEach((listener) => listener())
}

function readSaved(): ThemeSetting {
  try {
    return parseThemeSetting(localStorage.getItem(THEME_STORAGE_KEY))
  } catch {
    return 'system' // storage blocked
  }
}

function change(next: ThemeSetting) {
  if (next === current) return false
  current = next
  try {
    localStorage.setItem(THEME_STORAGE_KEY, next)
  } catch {
    // storage blocked: the setting lasts until the page closes
  }
  apply()
  return true
}

export function startTheme(): void {
  current = readSaved()
  apply()
  systemDark().addEventListener('change', apply)
  window.pgconsoleDesktop?.setTheme(current)
  window.pgconsoleDesktop?.onThemeChange((theme) => {
    if (THEME_SETTINGS.includes(theme)) change(theme)
  })
}

export function setTheme(next: ThemeSetting): void {
  if (change(next)) window.pgconsoleDesktop?.setTheme(next)
}

export function getTheme(): ThemeSetting {
  return current
}

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useTheme(): [ThemeSetting, (theme: ThemeSetting) => void] {
  return [useSyncExternalStore(subscribeTheme, getTheme), setTheme]
}

// Whether the page is dark now, for the few parts that can't follow the CSS variables.
export function useIsDark(): boolean {
  return useSyncExternalStore(subscribeTheme, () => document.documentElement.classList.contains('dark'))
}
