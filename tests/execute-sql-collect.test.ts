import { describe, it, expect, vi } from 'vitest'
import type { PartialMessage } from '@bufbuild/protobuf'
import { ExecuteSQLResponse } from '../src/gen/query_pb'
import { collectExecuteSQL } from '../src/hooks/useQuery'

// The ExecuteSQL stream: the PID, then the rows in batches (columns with the first), then the totals.

async function* stream(...messages: PartialMessage<ExecuteSQLResponse>[]) {
  for (const message of messages) yield new ExecuteSQLResponse(message)
}

const columns = [
  { name: 'id', type: 'int4', tableName: 't', schemaName: 'public', isPrimaryKey: true, isNullable: false, hasDefault: false },
  { name: 'label', type: 'text', tableName: 't', schemaName: 'public', isPrimaryKey: false, isNullable: true, hasDefault: false },
]

describe('collectExecuteSQL', () => {
  it('puts the batches together in order, keyed by column name', async () => {
    const onPid = vi.fn()
    const result = await collectExecuteSQL(stream(
      { backendPid: 42 },
      { columns, rows: [{ values: ['1', 'a'] }, { values: ['2', 'b'] }], backendPid: 42 },
      { rows: [{ values: ['3', ''] }], backendPid: 42 },
      { rows: [{ values: ['4', 'd'] }], rowCount: 4, executionTimeMs: 12, backendPid: 42 },
    ), onPid)
    expect(onPid).toHaveBeenCalledTimes(1)
    expect(onPid).toHaveBeenCalledWith(42)
    expect(result.columns).toEqual(columns)
    expect(result.rows).toEqual([{ id: '1', label: 'a' }, { id: '2', label: 'b' }, { id: '3', label: '' }, { id: '4', label: 'd' }])
    expect(result.rowCount).toBe(4)
    expect(result.executionTime).toBe(12)
    expect(result.error).toBe('')
    expect(result.backendPid).toBe(42)
  })

  it('reads a single message with everything in it', async () => {
    const result = await collectExecuteSQL(stream(
      { backendPid: 7 },
      { columns, rows: [{ values: ['1', 'a'] }], rowCount: 1, executionTimeMs: 3, backendPid: 7 },
    ))
    expect(result.rows).toEqual([{ id: '1', label: 'a' }])
    expect(result.rowCount).toBe(1)
  })

  it('returns a statement without rows by its row count', async () => {
    const result = await collectExecuteSQL(stream({ backendPid: 7 }, { rowCount: 3, executionTimeMs: 2, backendPid: 7 }))
    expect(result.columns).toEqual([])
    expect(result.rows).toEqual([])
    expect(result.rowCount).toBe(3)
  })

  it('returns the error of the last message', async () => {
    const onPid = vi.fn()
    const result = await collectExecuteSQL(stream({ backendPid: 7 }, { error: 'boom', executionTimeMs: 5, backendPid: 7 }), onPid)
    expect(result.error).toBe('boom')
    expect(result.rows).toEqual([])
    expect(onPid).toHaveBeenCalledTimes(1)
  })

  it('returns the id of a result the backend kept, with its first page and total', async () => {
    const result = await collectExecuteSQL(stream(
      { backendPid: 7 },
      { columns, rows: [{ values: ['1', 'a'] }], backendPid: 7 },
      { rows: [{ values: ['2', 'b'] }], rowCount: 20000, executionTimeMs: 9, backendPid: 7, resultId: 'r1' },
    ))
    expect(result.rows).toEqual([{ id: '1', label: 'a' }, { id: '2', label: 'b' }])
    expect(result.rowCount).toBe(20000)
    expect(result.resultId).toBe('r1')
  })

  it('has no result id for a result sent whole', async () => {
    const result = await collectExecuteSQL(stream({ backendPid: 7 }, { columns, rows: [{ values: ['1', 'a'] }], rowCount: 1, backendPid: 7 }))
    expect(result.resultId).toBeUndefined()
  })

  it('fails when the stream is empty', async () => {
    await expect(collectExecuteSQL(stream())).rejects.toThrow('No response received from server')
  })
})
