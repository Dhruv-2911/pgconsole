import { useState, useCallback, useMemo, useEffect, useRef } from 'react'
import type { ObjectType } from '../ObjectTree' // Used for SchemaTab.objectType
import { createId } from '@/lib/create-id'
import type { SqlFile } from '@/lib/desktop'
import { toastManager } from '../../ui/toast'
import { releaseResult } from '@/hooks/useQuery'

// The file a query tab is tied to (desktop app), and the hash of its text as last opened or
// saved (see sql-file-tabs.ts).
export interface TabFile extends SqlFile {
  savedHash: number
}

export interface QueryTab {
  type: 'query'
  id: string
  name: string // the file's name for a tab with a file
  content: string
  file?: TabFile
}

export interface SchemaTab {
  type: 'schema'
  id: string
  name: string
  schema: string
  table: string
  objectType?: ObjectType // 'table', 'view', 'materialized_view', 'function', 'procedure'
  arguments?: string // For function/procedure overloading
}

export type EditorTab = QueryTab | SchemaTab

export interface ColumnMetadata {
  name: string
  type: string
  tableName: string
  schemaName: string
  isPrimaryKey: boolean
  isNullable: boolean
  hasDefault: boolean
}

export interface QueryResult {
  columns: ColumnMetadata[]
  rows: Record<string, unknown>[]
  rowCount: number
  executionTime: number
  error?: string
  // Set when the backend kept the result (more than RESULT_PAGE_ROWS rows, SPEC-result-paging.md):
  // `rows` is its first page and `rowCount` its total; the grid fetches the other pages.
  resultId?: string
  // The backend was told to let the result go (its query ran again), and `rows` emptied.
  released?: boolean
}

export interface ResultTab {
  id: string
  title: string // e.g., "10:30:45" or "10:30:45 (1)" for multi-statement
  result: QueryResult
  sql?: string // Original SQL query for refresh
  searchPath?: string // The search_path it ran with (Export Query to File runs it again)
}

export interface TabState {
  tab: EditorTab
  resultTabs: ResultTab[]
  activeResultTabId: string | null
  isExecuting: boolean
  editorHeight: number
  foldedRanges?: string[] // Array of "from:to" strings for folded regions
}

export type PanelTab = 'context' | 'chat'

export interface RightPanelState {
  open: boolean
  activeTab: PanelTab
  width: number
}

// Defaults
const DEFAULT_EDITOR_HEIGHT = 0 // 0 means equal split (50/50)
const DEFAULT_RIGHT_PANEL_WIDTH = 320
const DEFAULT_LEFT_SIDEBAR_WIDTH = 240

interface ConnectionTabsState {
  tabs: TabState[]
  activeTabId: string
  tabCounter: number
  rightPanel: RightPanelState
  leftSidebarWidth: number
}

// ============ Content Storage (tabs, active states) ============
const CONTENT_STORAGE_KEY = 'pgconsole-editor'

interface PersistedTabContent {
  tab: EditorTab
}

interface PersistedConnectionContent {
  tabs: PersistedTabContent[]
  activeTabId: string
  tabCounter: number
  rightPanelOpen: boolean
}

interface PersistedContent {
  byConnection: Record<string, PersistedConnectionContent>
}

// ============ Layout Storage (dimensions) ============
const LAYOUT_STORAGE_KEY = 'pgconsole-layout'

interface PersistedConnectionLayout {
  editorHeight: number
  rightPanelWidth: number
  leftSidebarWidth: number
}

interface PersistedLayout {
  rightPanelActiveTab?: PanelTab // Global setting
  byConnection: Record<string, PersistedConnectionLayout>
}

function loadContentFromStorage(): PersistedContent {
  try {
    const stored = localStorage.getItem(CONTENT_STORAGE_KEY)
    if (!stored) return { byConnection: {} }
    return JSON.parse(stored)
  } catch {
    return { byConnection: {} }
  }
}

function loadLayoutFromStorage(): PersistedLayout {
  try {
    const stored = localStorage.getItem(LAYOUT_STORAGE_KEY)
    if (!stored) return { byConnection: {} }
    return JSON.parse(stored)
  } catch {
    return { byConnection: {} }
  }
}

// The same query ran again in an editor tab: its earlier kept results can go. Their tabs stay,
// with "This result is no longer kept" (the backend is told by the effect in useEditorTabs).
export function releaseRerunResults(resultTabs: ResultTab[], sql: string | undefined): ResultTab[] {
  if (sql === undefined) return resultTabs
  return resultTabs.map((rt) =>
    rt.sql === sql && rt.result.resultId && !rt.result.released
      ? { ...rt, result: { ...rt.result, rows: [], released: true } }
      : rt
  )
}

// The results the backend keeps for these tabs, by id, with their connection's id.
export function keptResults(tabsByConnection: Record<string, Pick<ConnectionTabsState, 'tabs'>>): Map<string, string> {
  const kept = new Map<string, string>()
  for (const [connectionId, state] of Object.entries(tabsByConnection)) {
    for (const t of state.tabs) {
      for (const rt of t.resultTabs) {
        if (rt.result.resultId && !rt.result.released) kept.set(rt.result.resultId, connectionId)
      }
    }
  }
  return kept
}

// The result tabs that exist, in every editor tab of every database. The grid's state for a
// result tab (staged edits, its filter) lives as long as its tab, not just while it's shown.
export function liveResultTabIds(tabsByConnection: Record<string, Pick<ConnectionTabsState, 'tabs'>>): Set<string> {
  const ids = new Set<string>()
  for (const state of Object.values(tabsByConnection)) {
    for (const t of state.tabs) for (const rt of t.resultTabs) ids.add(rt.id)
  }
  return ids
}

// `state` without the entries of result tabs that are gone; the same object if none is.
export function pruneResultTabState<T>(state: Record<string, T>, live: Set<string>): Record<string, T> {
  const gone = Object.keys(state).filter((id) => !live.has(id))
  if (gone.length === 0) return state
  const next = { ...state }
  for (const id of gone) delete next[id]
  return next
}

// Tells the backend to let go of the results in `kept` (from keptResults) that no result tab
// shows any more, and returns the results kept now.
export function releaseGoneResults(kept: Map<string, string>, tabsByConnection: Record<string, Pick<ConnectionTabsState, 'tabs'>>): Map<string, string> {
  const now = keptResults(tabsByConnection)
  for (const [resultId, connId] of kept) {
    if (!now.has(resultId)) releaseResult(connId, resultId)
  }
  return now
}

// The editor tab without this result tab. If it was the active one, the tab to its right
// becomes active, else the one to its left. Its kept result goes by releaseGoneResults.
export function withoutResultTab(state: TabState, resultTabId: string): TabState {
  const index = state.resultTabs.findIndex((rt) => rt.id === resultTabId)
  if (index === -1) return state
  const resultTabs = state.resultTabs.filter((rt) => rt.id !== resultTabId)
  const activeResultTabId = state.activeResultTabId === resultTabId
    ? (resultTabs[index] ?? resultTabs[index - 1])?.id ?? null
    : state.activeResultTabId
  return { ...state, resultTabs, activeResultTabId }
}

// Exported for tests.
export function loadFromStorage(): Record<string, ConnectionTabsState> {
  const content = loadContentFromStorage()
  const layout = loadLayoutFromStorage()
  const restored: Record<string, ConnectionTabsState> = {}
  const globalActiveTab = layout.rightPanelActiveTab ?? 'context'

  for (const [connId, connContent] of Object.entries(content.byConnection ?? {})) {
    const connLayout = layout.byConnection?.[connId]
    const editorHeight = connLayout?.editorHeight ?? DEFAULT_EDITOR_HEIGHT
    restored[connId] = {
      activeTabId: connContent.activeTabId,
      tabCounter: connContent.tabCounter || 0,
      rightPanel: {
        open: connContent.rightPanelOpen ?? true,
        activeTab: globalActiveTab,
        width: connLayout?.rightPanelWidth ?? DEFAULT_RIGHT_PANEL_WIDTH,
      },
      leftSidebarWidth: connLayout?.leftSidebarWidth ?? DEFAULT_LEFT_SIDEBAR_WIDTH,
      tabs: connContent.tabs.map((t) => ({
        tab: t.tab,
        resultTabs: [],
        activeResultTabId: null,
        isExecuting: false,
        editorHeight,
      })),
    }
  }
  return restored
}

// False when the tabs couldn't be kept, as when they're over the storage limit (about 5 MB).
export function saveContentToStorage(tabsByConnection: Record<string, ConnectionTabsState>): boolean {
  try {
    const toSave: PersistedContent = {
      byConnection: {},
    }

    for (const [connId, connState] of Object.entries(tabsByConnection)) {
      toSave.byConnection[connId] = {
        activeTabId: connState.activeTabId,
        tabCounter: connState.tabCounter,
        rightPanelOpen: connState.rightPanel.open,
        tabs: connState.tabs.map((t) => ({ tab: t.tab })),
      }
    }

    localStorage.setItem(CONTENT_STORAGE_KEY, JSON.stringify(toSave))
    return true
  } catch {
    return false
  }
}

function saveLayoutToStorage(tabsByConnection: Record<string, ConnectionTabsState>) {
  try {
    const toSave: PersistedLayout = {
      byConnection: {},
    }

    // Save global right panel active tab from any connection (they're all the same)
    const firstConnection = Object.values(tabsByConnection)[0]
    if (firstConnection) {
      toSave.rightPanelActiveTab = firstConnection.rightPanel.activeTab
    }

    for (const [connId, connState] of Object.entries(tabsByConnection)) {
      // Use the active tab's editor height, or the first tab's, or default
      const activeTab = connState.tabs.find((t) => t.tab.id === connState.activeTabId)
      const editorHeight = activeTab?.editorHeight ?? connState.tabs[0]?.editorHeight ?? DEFAULT_EDITOR_HEIGHT
      toSave.byConnection[connId] = {
        editorHeight,
        rightPanelWidth: connState.rightPanel.width,
        leftSidebarWidth: connState.leftSidebarWidth ?? DEFAULT_LEFT_SIDEBAR_WIDTH,
      }
    }

    localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(toSave))
  } catch {
    // Ignore storage errors
  }
}

export function useEditorTabs(connectionId: string) {
  // Store tabs per connection, initialized from localStorage
  const [tabsByConnection, setTabsByConnection] = useState<Record<string, ConnectionTabsState>>(loadFromStorage)

  // Save to localStorage when state changes. Big file tabs can fill it: say so once, until
  // the tabs fit again.
  const storageFull = useRef(false)
  useEffect(() => {
    const saved = saveContentToStorage(tabsByConnection)
    saveLayoutToStorage(tabsByConnection)
    if (!saved && !storageFull.current) {
      toastManager.add({
        title: "Your tabs aren't being kept",
        description: "Together they're over the page's storage limit (about 5 MB), so they won't come back as they are after a restart. Close a large file tab to make room; its file stays on disk.",
        type: 'warning',
      })
    }
    storageFull.current = !saved
  }, [tabsByConnection])

  // The backend lets go of a result it kept once no result tab shows it: its result tab or
  // editor tab was closed, or its query ran again. And of all of them when the editor goes.
  const keptRef = useRef(new Map<string, string>())
  useEffect(() => {
    keptRef.current = releaseGoneResults(keptRef.current, tabsByConnection)
  }, [tabsByConnection])
  const resultTabIds = useMemo(() => liveResultTabIds(tabsByConnection), [tabsByConnection])
  useEffect(() => () => {
    for (const [resultId, connId] of keptRef.current) releaseResult(connId, resultId)
  }, [])

  // Get global active tab from any existing connection, or default to 'context'
  const getGlobalActiveTab = (): PanelTab => {
    const firstConnection = Object.values(tabsByConnection)[0]
    return firstConnection?.rightPanel.activeTab ?? 'context'
  }

  // Get current connection's state
  const getDefaultRightPanel = (): RightPanelState => ({
    open: true,
    activeTab: getGlobalActiveTab(),
    width: DEFAULT_RIGHT_PANEL_WIDTH,
  })

  const currentState = tabsByConnection[connectionId] ?? {
    tabs: [],
    activeTabId: '',
    tabCounter: 0,
    rightPanel: getDefaultRightPanel(),
    leftSidebarWidth: DEFAULT_LEFT_SIDEBAR_WIDTH,
  }
  const tabs = currentState.tabs
  const activeTabId = currentState.activeTabId
  const rightPanel = currentState.rightPanel ?? getDefaultRightPanel()
  const leftSidebarWidth = currentState.leftSidebarWidth ?? DEFAULT_LEFT_SIDEBAR_WIDTH

  const activeTab = useMemo(
    () => tabs.find((t) => t.tab.id === activeTabId) ?? null,
    [tabs, activeTabId]
  )

  const getEmptyState = (): ConnectionTabsState => ({
    tabs: [],
    activeTabId: '',
    tabCounter: 0,
    rightPanel: getDefaultRightPanel(),
    leftSidebarWidth: DEFAULT_LEFT_SIDEBAR_WIDTH,
  })

  const setActiveTabId = useCallback((id: string) => {
    setTabsByConnection((prev) => ({
      ...prev,
      [connectionId]: {
        ...(prev[connectionId] ?? getEmptyState()),
        activeTabId: id,
      },
    }))
  }, [connectionId])

  const setTabs = useCallback((updater: (prev: TabState[]) => TabState[]) => {
    setTabsByConnection((prev) => {
      const current = prev[connectionId] ?? getEmptyState()
      return {
        ...prev,
        [connectionId]: {
          ...current,
          tabs: updater(current.tabs),
        },
      }
    })
  }, [connectionId])

  const createTab = useCallback((content = '', options?: { isExecuting?: boolean; file?: TabFile }) => {
    // Generate unique ID immediately, before state update
    // This ensures tabId is available even if React defers the state callback
    const newTabId = `tab-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`

    setTabsByConnection((prev) => {
      const current = prev[connectionId] ?? getEmptyState()
      // Inherit editor height from active tab, or use default (50/50) if no tabs
      const activeTab = current.tabs.find((t) => t.tab.id === current.activeTabId)
      const inheritedHeight = activeTab?.editorHeight ?? DEFAULT_EDITOR_HEIGHT
      const newTab: TabState = {
        tab: {
          type: 'query',
          id: newTabId,
          name: options?.file?.name ?? `SQL ${current.tabCounter + 1}`,
          content,
          file: options?.file,
        },
        resultTabs: [],
        activeResultTabId: null,
        isExecuting: options?.isExecuting ?? false,
        editorHeight: inheritedHeight,
      }
      return {
        ...prev,
        [connectionId]: {
          ...current,
          tabs: [newTab, ...current.tabs],
          activeTabId: newTabId,
          tabCounter: current.tabCounter + 1,
        },
      }
    })
    return newTabId
  }, [connectionId])

  const createSchemaTab = useCallback((schema: string, table: string, objectType?: ObjectType, args?: string) => {
    // Include args in tabId for function/procedure overloading
    const tabId = args !== undefined ? `schema.${schema}.${table}(${args})` : `schema.${schema}.${table}`

    setTabsByConnection((prev) => {
      const current = prev[connectionId] ?? getEmptyState()

      // Check if tab already exists (inside updater to avoid race conditions)
      const existingTab = current.tabs.find((t) => t.tab.id === tabId)
      if (existingTab) {
        // Just switch to existing tab
        return {
          ...prev,
          [connectionId]: {
            ...current,
            activeTabId: tabId,
          },
        }
      }

      // Create new tab
      const newTab: TabState = {
        tab: {
          type: 'schema',
          id: tabId,
          name: table,
          schema,
          table,
          objectType,
          arguments: args,
        },
        resultTabs: [],
        activeResultTabId: null,
        isExecuting: false,
        editorHeight: 0,
      }

      return {
        ...prev,
        [connectionId]: {
          ...current,
          tabs: [newTab, ...current.tabs],
          activeTabId: tabId,
        },
      }
    })
    return tabId
  }, [connectionId])

  const closeTab = useCallback((id: string) => {
    setTabsByConnection((prev) => {
      const current = prev[connectionId] ?? getEmptyState()
      const remaining = current.tabs.filter((t) => t.tab.id !== id)
      const newActiveId = current.activeTabId === id
        ? remaining[0]?.tab.id ?? ''
        : current.activeTabId
      return {
        ...prev,
        [connectionId]: {
          ...current,
          tabs: remaining,
          activeTabId: newActiveId,
        },
      }
    })
  }, [connectionId])

  const closeOtherTabs = useCallback((id: string) => {
    setTabs((prev) => prev.filter((t) => t.tab.id === id))
    setActiveTabId(id)
  }, [setTabs, setActiveTabId])

  const closeTabsToRight = useCallback((id: string) => {
    setTabs((prev) => {
      const index = prev.findIndex((t) => t.tab.id === id)
      if (index === -1) return prev
      return prev.slice(0, index + 1)
    })
  }, [setTabs])

  const closeAllTabs = useCallback(() => {
    setTabsByConnection((prev) => {
      const current = prev[connectionId] ?? getEmptyState()
      return {
        ...prev,
        [connectionId]: { ...current, tabs: [], activeTabId: '' },
      }
    })
  }, [connectionId])

  const updateTabContent = useCallback((id: string, content: string) => {
    setTabs((prev) =>
      prev.map((t) =>
        t.tab.id === id ? { ...t, tab: { ...t.tab, content } } : t
      )
    )
  }, [setTabs])

  // After a save: the tab follows its file (Save As… may give a new one) and takes its name.
  const setTabFile = useCallback((id: string, file: TabFile) => {
    setTabs((prev) =>
      prev.map((t) =>
        t.tab.id === id && t.tab.type === 'query' ? { ...t, tab: { ...t.tab, name: file.name, file } } : t
      )
    )
  }, [setTabs])

  const formatTimestamp = () => {
    return new Date().toLocaleTimeString('en-US', {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
  }

  const setTabResults = useCallback((id: string, results: QueryResult[], options?: { isExecuting?: boolean; sql?: string; searchPath?: string }) => {
    const timeStr = formatTimestamp()

    const newResultTabs: ResultTab[] = results.map((result, index) => {
      const isCancelled = result.error?.toLowerCase().includes('cancel')
      let title = results.length > 1 ? `${timeStr} (${index + 1})` : timeStr
      if (isCancelled) {
        title += ' (cancelled)'
      }
      return {
        id: createId(),
        title,
        result,
        sql: options?.sql,
        searchPath: options?.searchPath,
      }
    })

    setTabs((prev) =>
      prev.map((t) =>
        t.tab.id === id
          ? {
              ...t,
              resultTabs: [...newResultTabs, ...releaseRerunResults(t.resultTabs, options?.sql)],
              activeResultTabId: newResultTabs[0]?.id ?? t.activeResultTabId,
              ...(options?.isExecuting !== undefined && { isExecuting: options.isExecuting }),
            }
          : t
      )
    )
  }, [setTabs])

  const setActiveResultTab = useCallback((tabId: string, resultTabId: string) => {
    setTabs((prev) =>
      prev.map((t) =>
        t.tab.id === tabId ? { ...t, activeResultTabId: resultTabId } : t
      )
    )
  }, [setTabs])

  const closeResultTab = useCallback((tabId: string, resultTabId: string) => {
    setTabs((prev) =>
      prev.map((t) => (t.tab.id === tabId ? withoutResultTab(t, resultTabId) : t))
    )
  }, [setTabs])

  const setTabExecuting = useCallback((id: string, isExecuting: boolean) => {
    setTabs((prev) =>
      prev.map((t) => (t.tab.id === id ? { ...t, isExecuting } : t))
    )
  }, [setTabs])

  const setEditorHeight = useCallback((id: string, height: number) => {
    setTabs((prev) =>
      prev.map((t) => (t.tab.id === id ? { ...t, editorHeight: height } : t))
    )
  }, [setTabs])

  const setFoldedRanges = useCallback((id: string, ranges: string[]) => {
    setTabs((prev) =>
      prev.map((t) => (t.tab.id === id ? { ...t, foldedRanges: ranges } : t))
    )
  }, [setTabs])

  const getFoldedRanges = useCallback((id: string): string[] => {
    const tab = tabs.find((t) => t.tab.id === id)
    return tab?.foldedRanges ?? []
  }, [tabs])

  const setRightPanelOpen = useCallback((open: boolean) => {
    setTabsByConnection((prev) => {
      const current = prev[connectionId] ?? getEmptyState()
      return {
        ...prev,
        [connectionId]: {
          ...current,
          rightPanel: { ...current.rightPanel, open },
        },
      }
    })
  }, [connectionId])

  const setRightPanelActiveTab = useCallback((activeTab: PanelTab) => {
    setTabsByConnection((prev) => {
      // Update all connections with the same global active tab
      const updated: Record<string, ConnectionTabsState> = {}
      for (const [connId, connState] of Object.entries(prev)) {
        updated[connId] = {
          ...connState,
          rightPanel: { ...connState.rightPanel, activeTab },
        }
      }
      // Also update current connection if it doesn't exist yet
      if (!updated[connectionId]) {
        updated[connectionId] = {
          ...getEmptyState(),
          rightPanel: { ...getEmptyState().rightPanel, activeTab },
        }
      }
      return updated
    })
  }, [connectionId])

  const setRightPanelWidth = useCallback((width: number) => {
    setTabsByConnection((prev) => {
      const current = prev[connectionId] ?? getEmptyState()
      return {
        ...prev,
        [connectionId]: {
          ...current,
          rightPanel: { ...current.rightPanel, width },
        },
      }
    })
  }, [connectionId])

  const setLeftSidebarWidth = useCallback((width: number) => {
    setTabsByConnection((prev) => {
      const current = prev[connectionId] ?? getEmptyState()
      return {
        ...prev,
        [connectionId]: {
          ...current,
          leftSidebarWidth: width,
        },
      }
    })
  }, [connectionId])

  return {
    tabs,
    activeTab,
    activeTabId,
    setActiveTabId,
    createTab,
    createSchemaTab,
    closeTab,
    closeOtherTabs,
    closeTabsToRight,
    closeAllTabs,
    updateTabContent,
    setTabFile,
    setTabResults,
    setActiveResultTab,
    closeResultTab,
    resultTabIds,
    setTabExecuting,
    setEditorHeight,
    setFoldedRanges,
    getFoldedRanges,
    rightPanel,
    setRightPanelOpen,
    setRightPanelActiveTab,
    setRightPanelWidth,
    leftSidebarWidth,
    setLeftSidebarWidth,
  }
}
