import { describe, it, expect } from 'vitest'
import { createResultStore, estimateResultBytes, type ResultValue } from '../server/lib/result-store'

// The results the backend keeps for the grid (SPEC-result-paging.md decisions 1, 4, 6 and 7).

const HOUR = 60 * 60 * 1000

function clock() {
  let now = 0
  return { now: () => now, advance: (ms: number) => { now += ms } }
}

const columns = [{ name: 'id', type: 'int4' }, { name: 'name', type: 'text' }, { name: 'ok', type: 'bool' }]
const people: ResultValue[][] = [
  ['1', 'Cleo', 'true'],
  ['2', 'amir', null],
  ['3', 'Bea', 'false'],
  ['4', null, 'true'],
  ['5', 'bob', 'false'],
]

function keepPeople(store: ReturnType<typeof createResultStore>, owner = 'ann@example.com', connectionId = 'pg') {
  return store.keep({ owner, connectionId, columns, rows: people.map((row) => [...row]) })
}

describe('result store', () => {
  it('returns a range of rows in their order, with each one\'s index and the total', () => {
    const store = createResultStore()
    const id = keepPeople(store)
    expect(store.rows(id, 'ann@example.com', 'pg', { offset: 1, limit: 2 })).toEqual({
      rows: [['2', 'amir', null], ['3', 'Bea', 'false']],
      indexes: [1, 2],
      matchingRows: 5,
    })
    expect(store.rows(id, 'ann@example.com', 'pg', { offset: 4, limit: 10 })?.rows).toEqual([['5', 'bob', 'false']])
    expect(store.rows(id, 'ann@example.com', 'pg', { offset: 9, limit: 10 })).toEqual({ rows: [], indexes: [], matchingRows: 5 })
  })

  it('sorts and filters the whole result with the grid\'s rules', () => {
    const store = createResultStore()
    const id = keepPeople(store)
    const sorted = store.rows(id, 'ann@example.com', 'pg', { offset: 0, limit: 10, sortColumn: 'name' })!
    expect(sorted.rows.map((r) => r[1])).toEqual(['amir', 'Bea', 'bob', 'Cleo', null])
    expect(sorted.indexes).toEqual([1, 2, 4, 0, 3])
    const desc = store.rows(id, 'ann@example.com', 'pg', { offset: 0, limit: 2, sortColumn: 'id', sortDescending: true })!
    expect(desc.indexes).toEqual([4, 3])
    const filtered = store.rows(id, 'ann@example.com', 'pg', { offset: 0, limit: 10, filter: 'B' })!
    expect(filtered).toEqual({ rows: [['3', 'Bea', 'false'], ['5', 'bob', 'false']], indexes: [2, 4], matchingRows: 2 })
    const both = store.rows(id, 'ann@example.com', 'pg', { offset: 1, limit: 10, filter: 'TRUE', sortColumn: 'id', sortDescending: true })!
    expect(both).toEqual({ rows: [['1', 'Cleo', 'true']], indexes: [0], matchingRows: 2 })
  })

  it('refuses a sort column the result doesn\'t have', () => {
    const store = createResultStore()
    const id = keepPeople(store)
    expect(() => store.rows(id, 'ann@example.com', 'pg', { offset: 0, limit: 1, sortColumn: 'nope' })).toThrow('no column "nope"')
  })

  it('works out a sort or filter once while it is unchanged', () => {
    const store = createResultStore()
    let reads = 0
    const rows = people.map((row) => new Proxy([...row], { get: (target, key) => { if (key === '1') reads++; return Reflect.get(target, key) } }))
    const id = store.keep({ owner: 'ann@example.com', connectionId: 'pg', columns, rows })
    store.rows(id, 'ann@example.com', 'pg', { offset: 0, limit: 2, sortColumn: 'name' })
    const first = reads
    expect(first).toBeGreaterThan(0)
    store.rows(id, 'ann@example.com', 'pg', { offset: 2, limit: 2, sortColumn: 'name' })
    expect(reads).toBe(first)
    store.rows(id, 'ann@example.com', 'pg', { offset: 0, limit: 2, sortColumn: 'name', sortDescending: true })
    expect(reads).toBeGreaterThan(first)
  })

  it('belongs to the user who ran it, on its connection', () => {
    const store = createResultStore()
    const id = keepPeople(store)
    expect(store.rows(id, 'eve@example.com', 'pg', { offset: 0, limit: 1 })).toBeUndefined()
    expect(store.rows(id, 'ann@example.com', 'other', { offset: 0, limit: 1 })).toBeUndefined()
    expect(store.release(id, 'eve@example.com', 'pg')).toBe(false)
    expect(store.rows(id, 'ann@example.com', 'pg', { offset: 0, limit: 1 })?.rows).toHaveLength(1)
  })

  it('lets a result go when it is released', () => {
    const store = createResultStore()
    const id = keepPeople(store)
    expect(store.release(id, 'ann@example.com', 'pg')).toBe(true)
    expect(store.rows(id, 'ann@example.com', 'pg', { offset: 0, limit: 1 })).toBeUndefined()
    expect(store.release(id, 'ann@example.com', 'pg')).toBe(false)
    expect(store.keptBytes()).toBe(0)
  })

  it('lets a result go after an hour unused, and a fetch counts as use', () => {
    const time = clock()
    const store = createResultStore({ now: time.now })
    const id = keepPeople(store)
    time.advance(HOUR - 1)
    expect(store.rows(id, 'ann@example.com', 'pg', { offset: 0, limit: 1 })).toBeDefined()
    time.advance(HOUR)
    expect(store.rows(id, 'ann@example.com', 'pg', { offset: 0, limit: 1 })).toBeDefined()
    time.advance(HOUR + 1)
    store.sweep()
    expect(store.keptBytes()).toBe(0)
    expect(store.rows(id, 'ann@example.com', 'pg', { offset: 0, limit: 1 })).toBeUndefined()
  })

  it('lets the least recently used results go when the kept results pass the limit', () => {
    const time = clock()
    const one = estimateResultBytes(people)
    const store = createResultStore({ now: time.now, maxBytes: 3 * one })
    const a = keepPeople(store)
    time.advance(1)
    const b = keepPeople(store)
    time.advance(1)
    const c = keepPeople(store)
    expect(store.keptBytes()).toBe(3 * one)
    time.advance(1)
    store.rows(a, 'ann@example.com', 'pg', { offset: 0, limit: 1 }) // a is used again: b is now the oldest
    time.advance(1)
    const d = keepPeople(store, 'zed@example.com')
    expect(store.rows(b, 'ann@example.com', 'pg', { offset: 0, limit: 1 })).toBeUndefined()
    for (const [id, owner] of [[a, 'ann@example.com'], [c, 'ann@example.com'], [d, 'zed@example.com']]) {
      expect(store.rows(id, owner, 'pg', { offset: 0, limit: 1 })).toBeDefined()
    }
    expect(store.keptBytes()).toBe(3 * one)
  })

  it('keeps a result larger than the limit on its own, letting all others go', () => {
    const one = estimateResultBytes(people)
    const store = createResultStore({ maxBytes: one - 1 })
    const a = keepPeople(store)
    const b = keepPeople(store)
    expect(store.rows(a, 'ann@example.com', 'pg', { offset: 0, limit: 1 })).toBeUndefined()
    expect(store.rows(b, 'ann@example.com', 'pg', { offset: 0, limit: 1 })).toBeDefined()
  })

  it('estimates a result\'s memory from its values\' length, with what each value and row costs', () => {
    expect(estimateResultBytes([['abc', null], ['', 'de']])).toBe(estimateResultBytes([['ab', null], ['', 'def']]))
    expect(estimateResultBytes([['abcd']]) - estimateResultBytes([['a']])).toBe(3)
    expect(estimateResultBytes([['a', 'b']]) - estimateResultBytes([['a', null]])).toBeGreaterThan(1)
    expect(estimateResultBytes([['a'], ['a']]) - estimateResultBytes([['a']])).toBeGreaterThan(1)
  })
})
