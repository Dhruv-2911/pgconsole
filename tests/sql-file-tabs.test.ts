import { afterEach, describe, it, expect, vi } from 'vitest'
import { isDirty, textHash } from '../src/lib/sql-file-tabs'
import { loadFromStorage, saveContentToStorage, type QueryTab, type TabFile } from '../src/components/sql-editor/hooks/useEditorTabs'

const fileFor = (content: string): TabFile => ({
  path: '/home/me/orders.sql', name: 'orders.sql', eol: 'crlf', bom: true, mtimeMs: 1734950000123.456, size: 42, savedHash: textHash(content),
})
const queryTab = (content: string, file?: TabFile): QueryTab => ({ type: 'query', id: 'tab-1', name: file?.name ?? 'SQL 1', content, file })

describe('textHash', () => {
  it('is a whole number under 2^53, the same for the same text', () => {
    const hash = textHash('select 1;\n')
    expect(Number.isSafeInteger(hash) && hash >= 0).toBe(true)
    expect(textHash('select 1;\n')).toBe(hash)
  })

  it('differs for texts that differ by one character, case or order', () => {
    const texts = ['select 1;', 'select 2;', 'Select 1;', 'select 1; ', '1 select;', '', '\n', 'naïve ☕']
    expect(new Set(texts.map(textHash)).size).toBe(texts.length)
  })
})

describe('isDirty', () => {
  it('is false for a tab without a file, whatever its text', () => {
    expect(isDirty(queryTab('select 1;'))).toBe(false)
    expect(isDirty({ type: 'schema', id: 's', name: 'orders', schema: 'public', table: 'orders' })).toBe(false)
  })

  it('follows edits: changed, changed back, then saved', () => {
    const file = fileFor('select 1;\n')
    expect(isDirty(queryTab('select 1;\n', file))).toBe(false)
    expect(isDirty(queryTab('select 12;\n', file))).toBe(true)
    expect(isDirty(queryTab('select 1;\n', file))).toBe(false)
    expect(isDirty(queryTab('select 12;\n', { ...file, savedHash: textHash('select 12;\n') }))).toBe(false)
  })
})

describe("the tabs in the page's storage", () => {
  function fakeStorage(setItem?: () => void) {
    const items = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: setItem ?? ((key: string, value: string) => void items.set(key, value)),
    })
  }
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const state = (tab: QueryTab) => ({
    conn: {
      tabs: [{ tab, resultTabs: [], activeResultTabId: null, isExecuting: false, editorHeight: 0 }],
      activeTabId: tab.id,
      tabCounter: 1,
      rightPanel: { open: true, activeTab: 'context' as const, width: 320 },
      leftSidebarWidth: 240,
    },
  })

  it('keep a tab’s file, read back after a restart', () => {
    fakeStorage()
    const tab = queryTab('select 12;\n', fileFor('select 1;\n'))
    expect(saveContentToStorage(state(tab))).toBe(true)
    const restored = loadFromStorage().conn.tabs[0].tab
    expect(restored).toEqual(tab)
    expect(isDirty(restored)).toBe(true)
  })

  it('say when they could not be saved (over the storage limit)', () => {
    fakeStorage(() => {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError')
    })
    expect(saveContentToStorage(state(queryTab('select 1;')))).toBe(false)
  })
})
