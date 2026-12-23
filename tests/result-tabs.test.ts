import { describe, it, expect, vi, beforeEach } from 'vitest'
import { keptResults, liveResultTabIds, pruneResultTabState, releaseGoneResults, releaseRerunResults, withoutResultTab, type QueryResult, type ResultTab, type TabState } from '../src/components/sql-editor/hooks/useEditorTabs'
import { releaseResult } from '../src/hooks/useQuery'

vi.mock('../src/hooks/useQuery', () => ({ releaseResult: vi.fn() }))

// When the page lets the backend drop a result it kept (SPEC-result-paging.md decision 7).

const result = (resultId?: string): QueryResult => ({
  columns: [{ name: 'id', type: 'int4', tableName: '', schemaName: '', isPrimaryKey: false, isNullable: true, hasDefault: false }],
  rows: [{ id: '1' }],
  rowCount: resultId ? 20000 : 1,
  executionTime: 5,
  resultId,
})
const resultTab = (id: string, sql: string, resultId?: string): ResultTab => ({ id, title: id, sql, result: result(resultId) })
const tabState = (id: string, resultTabs: ResultTab[]): TabState => ({
  tab: { type: 'query', id, name: id, content: '' },
  resultTabs,
  activeResultTabId: resultTabs[0]?.id ?? null,
  isExecuting: false,
  editorHeight: 0,
})

describe('releaseRerunResults', () => {
  it('lets go of earlier kept results of the same query, keeping their tabs', () => {
    const tabs = [resultTab('a', 'select * from big', 'r1'), resultTab('b', 'select * from other', 'r2'), resultTab('c', 'select * from big')]
    const next = releaseRerunResults(tabs, 'select * from big')
    expect(next.map((t) => t.id)).toEqual(['a', 'b', 'c'])
    expect(next[0].result).toMatchObject({ resultId: 'r1', released: true, rows: [] })
    expect(next[1]).toBe(tabs[1])
    expect(next[2]).toBe(tabs[2]) // a result sent whole stays as it is
  })

  it('changes nothing without the query\'s text', () => {
    const tabs = [resultTab('a', 'select * from big', 'r1')]
    expect(releaseRerunResults(tabs, undefined)).toEqual(tabs)
  })
})

describe('keptResults', () => {
  it('lists the kept results of every connection\'s result tabs, with their connection', () => {
    const released = resultTab('d', 'q', 'r4')
    released.result = { ...released.result, released: true }
    const kept = keptResults({
      pg: { tabs: [tabState('t1', [resultTab('a', 'q', 'r1'), resultTab('b', 'q')]), tabState('t2', [resultTab('c', 'q', 'r3')])] },
      other: { tabs: [tabState('t3', [released, resultTab('e', 'q', 'r5')])] },
    })
    expect([...kept]).toEqual([['r1', 'pg'], ['r3', 'pg'], ['r5', 'other']])
  })
})

describe('withoutResultTab', () => {
  const tabs = () => [resultTab('a', 'q1'), resultTab('b', 'q2'), resultTab('c', 'q3')]
  const close = (active: string, id: string) => {
    const next = withoutResultTab({ ...tabState('t1', tabs()), activeResultTabId: active }, id)
    return { ids: next.resultTabs.map((t) => t.id), active: next.activeResultTabId }
  }

  it('makes the tab to the right of the closed active tab active', () => {
    expect(close('b', 'b')).toEqual({ ids: ['a', 'c'], active: 'c' })
    expect(close('a', 'a')).toEqual({ ids: ['b', 'c'], active: 'b' })
  })

  it('makes the tab to its left active when it was the last on the right', () => {
    expect(close('c', 'c')).toEqual({ ids: ['a', 'b'], active: 'b' })
  })

  it('keeps the active tab when another tab closes', () => {
    expect(close('a', 'c')).toEqual({ ids: ['a', 'b'], active: 'a' })
    expect(close('c', 'a')).toEqual({ ids: ['b', 'c'], active: 'c' })
  })

  it('leaves no tab and none active when the last one closes', () => {
    const next = withoutResultTab(tabState('t1', [resultTab('a', 'q')]), 'a')
    expect(next.resultTabs).toEqual([])
    expect(next.activeResultTabId).toBeNull()
  })
})

describe('releaseGoneResults', () => {
  beforeEach(() => vi.mocked(releaseResult).mockClear())

  // Closes result tab `id` of editor tab `tabId`, as useEditorTabs' closeResultTab does
  const closing = (state: Record<string, { tabs: TabState[] }>, connectionId: string, tabId: string, id: string) => ({
    ...state,
    [connectionId]: { tabs: state[connectionId].tabs.map((t) => (t.tab.id === tabId ? withoutResultTab(t, id) : t)) },
  })

  it('lets go of a closed tab\'s kept result once, and of no other', () => {
    const before = {
      pg: { tabs: [tabState('t1', [resultTab('a', 'q1', 'r1'), resultTab('b', 'q2', 'r2'), resultTab('c', 'q3')]), tabState('t2', [resultTab('d', 'q1', 'r3')])] },
      other: { tabs: [tabState('t3', [resultTab('e', 'q1', 'r4')])] },
    }
    let kept = releaseGoneResults(new Map(), before)
    expect(releaseResult).not.toHaveBeenCalled()

    const after = closing(before, 'pg', 't1', 'a')
    kept = releaseGoneResults(kept, after)
    expect(vi.mocked(releaseResult).mock.calls).toEqual([['pg', 'r1']])
    expect([...kept.keys()]).toEqual(['r2', 'r3', 'r4'])

    releaseGoneResults(kept, after) // the tabs change again for another reason
    expect(releaseResult).toHaveBeenCalledTimes(1)
  })

  it('doesn\'t let go again of a result that was let go when its query ran again', () => {
    const first = { pg: { tabs: [tabState('t1', [resultTab('a', 'q1', 'r1')])] } }
    let kept = releaseGoneResults(new Map(), first)
    const rerun = { pg: { tabs: [tabState('t1', [resultTab('b', 'q1', 'r2'), ...releaseRerunResults(first.pg.tabs[0].resultTabs, 'q1')])] } }
    kept = releaseGoneResults(kept, rerun)
    expect(vi.mocked(releaseResult).mock.calls).toEqual([['pg', 'r1']])

    releaseGoneResults(kept, closing(rerun, 'pg', 't1', 'a'))
    expect(releaseResult).toHaveBeenCalledTimes(1)
  })

  it('needs nothing let go when a result sent whole closes', () => {
    const before = { pg: { tabs: [tabState('t1', [resultTab('a', 'q1'), resultTab('b', 'q2', 'r2')])] } }
    const kept = releaseGoneResults(releaseGoneResults(new Map(), before), closing(before, 'pg', 't1', 'a'))
    expect(releaseResult).not.toHaveBeenCalled()
    expect([...kept.keys()]).toEqual(['r2'])
  })
})

// The grid keeps state per result tab (staged edits, the filter). It goes only with its result
// tab, not when another editor tab or database is shown.
describe('liveResultTabIds', () => {
  it('lists the result tabs of every editor tab of every database', () => {
    const ids = liveResultTabIds({
      app: { tabs: [tabState('q1', [resultTab('a', 'x'), resultTab('b', 'y')]), tabState('q2', [resultTab('c', 'z')])] },
      other: { tabs: [tabState('q3', [resultTab('d', 'w')]), tabState('q4', [])] },
    })
    expect([...ids].sort()).toEqual(['a', 'b', 'c', 'd'])
  })
})

describe('pruneResultTabState', () => {
  it("keeps another editor tab's entries and drops a closed result tab's", () => {
    const state = { a: 'edits in q1', c: 'edits in q2', gone: 'closed' }
    expect(pruneResultTabState(state, new Set(['a', 'b', 'c']))).toEqual({ a: 'edits in q1', c: 'edits in q2' })
  })

  it('returns the same object when nothing is gone', () => {
    const state = { a: 1 }
    expect(pruneResultTabState(state, new Set(['a', 'b']))).toBe(state)
  })
})
