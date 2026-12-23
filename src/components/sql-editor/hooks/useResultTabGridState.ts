import { useState } from 'react'
import type { DisplayRow, KeptChanges } from '../QueryResults'
import { pruneResultTabState } from './useEditorTabs'

// The grid's state for each result tab: its rows with their staged edits, a kept result's staged
// changes, and its filter. EditorArea holds it, as it stays mounted while QueryResults goes with a
// schema tab or a database without query tabs. A result tab's state goes only with the tab
// itself (`resultTabIds`: every result tab of every editor tab and database).
export function useResultTabGridState(resultTabIds: Set<string>) {
  const [displayRowsMap, setDisplayRowsMap] = useState<Record<string, DisplayRow[]>>({})
  const [keptChangesMap, setKeptChangesMap] = useState<Record<string, KeptChanges>>({})
  // The filter box: what's typed, and what the grid applies after the debounce
  const [filterInputs, setFilterInputs] = useState<Record<string, string>>({})
  const [debouncedFilters, setDebouncedFilters] = useState<Record<string, string>>({})

  // When result tabs go, so does their state (adjusted while rendering, as React suggests for
  // state that follows a prop)
  const [prunedFor, setPrunedFor] = useState(resultTabIds)
  if (prunedFor !== resultTabIds) {
    setPrunedFor(resultTabIds)
    setDisplayRowsMap((prev) => pruneResultTabState(prev, resultTabIds))
    setKeptChangesMap((prev) => pruneResultTabState(prev, resultTabIds))
    setFilterInputs((prev) => pruneResultTabState(prev, resultTabIds))
    setDebouncedFilters((prev) => pruneResultTabState(prev, resultTabIds))
  }

  return { displayRowsMap, setDisplayRowsMap, keptChangesMap, setKeptChangesMap, filterInputs, setFilterInputs, debouncedFilters, setDebouncedFilters }
}
export type ResultTabGridState = ReturnType<typeof useResultTabGridState>
