import { useEffect, useEffectEvent, useRef, useState } from 'react'
import type { MenuCommand } from '@/lib/desktop'
import { isDirty, textHash } from '@/lib/sql-file-tabs'
import { toastManager } from '../../ui/toast'
import type { QueryTab, useEditorTabs } from './useEditorTabs'

export type SaveAnswer = 'save' | 'discard' | 'cancel'

// Query tabs tied to .sql files in the desktop app (SPEC-sql-files.md): File → Open…, Save and
// Save As… from the menu, and closing a changed file tab asks first. While mounted with a
// database, the File menu's file items are enabled.
export function useSqlFiles(editorTabs: ReturnType<typeof useEditorTabs>, connectionId: string) {
  // The close prompt for a changed file tab, while it's shown.
  const [closePrompt, setClosePrompt] = useState<{ name: string; answer: (answer: SaveAnswer) => void } | null>(null)
  const saving = useRef(new Set<string>())

  // Save, or Save As… (which Save is for a tab without a file). True once the file is written.
  const save = async (tab: QueryTab, as: boolean): Promise<boolean> => {
    const desktop = window.pgconsoleDesktop
    if (!desktop || saving.current.has(tab.id)) return false
    saving.current.add(tab.id)
    try {
      const { content, file } = tab
      const saved = file && !as
        ? await desktop.saveSqlFile(file, content)
        : await desktop.saveSqlFileAs(file?.name ?? `${tab.name}.sql`, content, file)
      if (!saved) return false
      if ('error' in saved) {
        toastManager.add({ title: "Couldn't save", description: saved.error, type: 'error' })
        return false
      }
      editorTabs.setTabFile(tab.id, { ...saved, savedHash: textHash(content) })
      return true
    } catch (err) {
      toastManager.add({ title: "Couldn't save", description: err instanceof Error ? err.message : String(err), type: 'error' })
      return false
    } finally {
      saving.current.delete(tab.id)
    }
  }

  // A file already open in a tab of this database: Open switches to it.
  const open = async () => {
    const opened = await window.pgconsoleDesktop!.openSqlFile()
    if (!opened) return
    if ('error' in opened) {
      toastManager.add({ title: "Couldn't open", description: opened.error, type: 'error' })
      return
    }
    const existing = editorTabs.tabs.find((t) => t.tab.type === 'query' && t.tab.file?.path === opened.file.path)
    if (existing) editorTabs.setActiveTabId(existing.tab.id)
    else editorTabs.createTab(opened.text, { file: { ...opened.file, savedHash: textHash(opened.text) } })
  }

  const onMenuCommand = useEffectEvent((command: MenuCommand) => {
    const active = editorTabs.activeTab?.tab
    switch (command) {
      case 'open-sql-file':
        void open()
        break
      case 'save-sql-file':
      case 'save-sql-file-as':
        if (active?.type === 'query') void save(active, command === 'save-sql-file-as')
        break
      // 'run-sql-file' is Task 15's dialog and 'dump-sql-file' Task 16's (tasks/sql-files-todo.md).
    }
  })

  useEffect(() => {
    const desktop = window.pgconsoleDesktop
    if (!desktop || !connectionId) return
    desktop.setDatabaseOpen(true)
    const unsubscribe = desktop.onMenuCommand((command) => onMenuCommand(command))
    return () => {
      unsubscribe()
      desktop.setDatabaseOpen(false)
    }
  }, [connectionId])

  const ask = (name: string) =>
    new Promise<SaveAnswer>((resolve) => {
      setClosePrompt({
        name,
        answer: (answer) => {
          setClosePrompt(null)
          resolve(answer)
        },
      })
    })

  // Asks about each changed file tab in turn, saving it when asked to, and then closes them:
  // with close() when every tab may close, or one by one up to the one that was cancelled.
  const closeAsking = async (ids: string[], close: () => void) => {
    const closable: string[] = []
    for (const id of ids) {
      const tab = editorTabs.tabs.find((t) => t.tab.id === id)?.tab
      if (tab?.type === 'query' && isDirty(tab)) {
        const answer = await ask(tab.name)
        if (answer === 'cancel') break
        if (answer === 'save' && !(await save(tab, false))) break
      }
      closable.push(id)
    }
    if (closable.length === ids.length) close()
    else closable.forEach(editorTabs.closeTab)
  }

  const ids = editorTabs.tabs.map((t) => t.tab.id)
  const closers = {
    closeTab: (id: string) => void closeAsking([id], () => editorTabs.closeTab(id)),
    closeOtherTabs: (id: string) => {
      editorTabs.setActiveTabId(id)
      void closeAsking(ids.filter((other) => other !== id), () => editorTabs.closeOtherTabs(id))
    },
    closeTabsToRight: (id: string) => {
      const index = ids.indexOf(id)
      void closeAsking(index === -1 ? [] : ids.slice(index + 1), () => editorTabs.closeTabsToRight(id))
    },
    closeAllTabs: () => void closeAsking(ids, editorTabs.closeAllTabs),
  }

  return { closers, closePrompt }
}
