import { readFileSync } from 'fs'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { THEME_SETTINGS, THEME_STORAGE_KEY, isDarkTheme, parseThemeSetting, type ThemeSetting } from '../src/lib/theme'

describe('parseThemeSetting', () => {
  it.each([
    ['light', 'light'],
    ['dark', 'dark'],
    ['system', 'system'],
    [null, 'system'], // nothing saved yet
    [undefined, 'system'],
    ['Dark', 'system'],
    ['', 'system'],
    [1, 'system'],
  ])('%o → %s', (value, expected) => {
    expect(parseThemeSetting(value)).toBe(expected)
  })
})

describe('isDarkTheme', () => {
  it('follows the system only for System', () => {
    expect(isDarkTheme('system', true)).toBe(true)
    expect(isDarkTheme('system', false)).toBe(false)
    expect(isDarkTheme('dark', false)).toBe(true)
    expect(isDarkTheme('light', true)).toBe(false)
  })
})

// The inline script in index.html sets the class before the page's CSS and React load, so the
// page never flashes light. It must decide exactly as isDarkTheme does.
describe("index.html's inline theme script", () => {
  const html = readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8')
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]

  const run = (saved: string | null, systemDark: boolean, storageThrows = false) => {
    const classes = new Set<string>()
    const document = { documentElement: { classList: { toggle: (name: string, on: boolean) => (on ? classes.add(name) : classes.delete(name)) } } }
    const localStorage = {
      getItem: (key: string) => {
        if (storageThrows) throw new Error('blocked')
        return key === THEME_STORAGE_KEY ? saved : null
      },
    }
    const matchMedia = (query: string) => ({ matches: query === '(prefers-color-scheme: dark)' && systemDark })
    new Function('document', 'localStorage', 'matchMedia', script!)(document, localStorage, matchMedia)
    return classes.has('dark')
  }

  it('is in the head, before the app', () => {
    expect(script).toBeDefined()
    expect(html.indexOf('<script>')).toBeLessThan(html.indexOf('</head>'))
  })

  it.each([...THEME_SETTINGS, null, 'bogus'])('saved %o', (saved) => {
    for (const systemDark of [true, false]) {
      expect(run(saved, systemDark)).toBe(isDarkTheme(parseThemeSetting(saved), systemDark))
    }
  })

  it('still follows the system when storage is blocked', () => {
    expect(run(null, true, true)).toBe(true)
    expect(run(null, false, true)).toBe(false)
  })
})

describe('the theme store', () => {
  let storage: Map<string, string>
  let systemDark: boolean
  let mediaListener: (() => void) | undefined
  let html: Set<string>
  let desktopTheme: ThemeSetting[]
  let desktopListener: ((theme: ThemeSetting) => void) | undefined

  const load = async (desktop = false) => {
    vi.resetModules()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    })
    vi.stubGlobal('document', {
      documentElement: { classList: { toggle: (name: string, on: boolean) => (on ? html.add(name) : html.delete(name)) } },
    })
    vi.stubGlobal('window', {
      matchMedia: () => ({
        get matches() {
          return systemDark
        },
        addEventListener: (_: string, listener: () => void) => (mediaListener = listener),
      }),
      pgconsoleDesktop: desktop
        ? {
            setTheme: (theme: ThemeSetting) => desktopTheme.push(theme),
            onThemeChange: (listener: (theme: ThemeSetting) => void) => {
              desktopListener = listener
              return () => {}
            },
          }
        : undefined,
    })
    return import('../src/hooks/useTheme')
  }

  beforeEach(() => {
    storage = new Map()
    systemDark = false
    mediaListener = undefined
    html = new Set()
    desktopTheme = []
    desktopListener = undefined
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('starts from the saved setting', async () => {
    storage.set(THEME_STORAGE_KEY, 'dark')
    const theme = await load()
    theme.startTheme()
    expect(theme.getTheme()).toBe('dark')
    expect(html.has('dark')).toBe(true)
  })

  it('follows the system while set to System, and stops when set to Light', async () => {
    const theme = await load()
    theme.startTheme()
    expect(html.has('dark')).toBe(false)
    systemDark = true
    mediaListener!()
    expect(html.has('dark')).toBe(true)

    theme.setTheme('light')
    expect(html.has('dark')).toBe(false)
    expect(storage.get(THEME_STORAGE_KEY)).toBe('light')
    mediaListener!()
    expect(html.has('dark')).toBe(false)
  })

  it('tells its subscribers about a change', async () => {
    const theme = await load()
    theme.startTheme()
    const seen: ThemeSetting[] = []
    const unsubscribe = theme.subscribeTheme(() => seen.push(theme.getTheme()))
    theme.setTheme('dark')
    theme.setTheme('dark') // no change, no news
    unsubscribe()
    theme.setTheme('light')
    expect(seen).toEqual(['dark'])
  })

  it("tells its subscribers when the system's colour scheme changes", async () => {
    const theme = await load()
    theme.startTheme()
    const seen: boolean[] = []
    theme.subscribeTheme(() => seen.push(html.has('dark')))
    systemDark = true
    mediaListener!()
    expect(seen).toEqual([true])
  })

  describe('in the desktop app', () => {
    it("tells the app the page's setting at startup and on every change", async () => {
      storage.set(THEME_STORAGE_KEY, 'dark')
      const theme = await load(true)
      theme.startTheme()
      theme.setTheme('light')
      expect(desktopTheme).toEqual(['dark', 'light'])
    })

    it('takes a choice from View → Theme without sending it back', async () => {
      const theme = await load(true)
      theme.startTheme()
      desktopListener!('dark')
      expect(theme.getTheme()).toBe('dark')
      expect(storage.get(THEME_STORAGE_KEY)).toBe('dark')
      expect(html.has('dark')).toBe(true)
      expect(desktopTheme).toEqual(['system'])
    })

    it('ignores a value from the app that is not a setting', async () => {
      const theme = await load(true)
      theme.startTheme()
      desktopListener!('purple' as ThemeSetting)
      expect(theme.getTheme()).toBe('system')
    })
  })
})
