import { describe, it, expect } from 'vitest'
import { keptResults, releaseRerunResults, type QueryResult, type ResultTab, type TabState } from '../src/components/sql-editor/hooks/useEditorTabs'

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
