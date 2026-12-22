import os from 'os'
import path from 'path'
import { mkdtemp, rm, writeFile } from 'fs/promises'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readJson } from '../server/lib/import/json'
import { ImportFileError, type ImportRow } from '../server/lib/import/types'
import { createWriter } from '../src/lib/export/formats'
import type { ExportColumn } from '../src/lib/export/types'

let dir: string
let files = 0

beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'pgc-import-json-'))
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function read(content: string | Uint8Array, options: { maxBytes?: number } = {}) {
  const file = path.join(dir, `${++files}.json`)
  await writeFile(file, content)
  const source = await readJson(file, options)
  const rows: ImportRow[] = []
  for await (const row of source.rows) rows.push(row)
  return { columns: source.columns, rows }
}

describe('readJson', () => {
  it('makes columns of the keys in the order they first appear; a missing key is NULL', async () => {
    expect(await read('[{"a": 1, "b": "x"}, {"b": "y", "c": true}, {"a": null}]')).toEqual({
      columns: ['a', 'b', 'c'],
      rows: [
        { row: 1, values: ['1', 'x', null] },
        { row: 2, values: [null, 'y', 'true'] },
        { row: 3, values: [null, null, null] },
      ],
    })
  })

  it('keeps every digit of a number as the file writes it', async () => {
    const { rows } = await read('[{"n": 123456789012345678901234567890}, {"n": -0.5}, {"n": 1E400}, {"n": -0}, {"n": 0.10}]')
    expect(rows.map((r) => r.values[0])).toEqual(['123456789012345678901234567890', '-0.5', '1E400', '-0', '0.10'])
  })

  it('reads booleans as true and false, and strings as they are, empty ones too', async () => {
    const { rows } = await read('[{"b": true, "s": ""}, {"b": false, "s": "say \\"hi\\"\\n=1+2"}]')
    expect(rows.map((r) => r.values)).toEqual([['true', ''], ['false', 'say "hi"\n=1+2']])
  })

  it('writes nested objects and arrays as JSON text, their numbers keeping their digits', async () => {
    const { rows } = await read('[{"o": {"x": 1.10, "y": [true, null, "s"]}, "a": [12345678901234567890]}]')
    expect(rows[0].values).toEqual(['{"x":1.10,"y":[true,null,"s"]}', '[12345678901234567890]'])
  })

  it('skips a byte-order mark', async () => {
    expect((await read('\uFEFF[{"id": 1}]')).columns).toEqual(['id'])
  })

  it.each([
    ['text that is not JSON', '[{"a": 1},]', /^This file isn't valid JSON: /],
    ['an object', '{"a": 1}', "This JSON file isn't an array of objects"],
    ['a number', '42', "This JSON file isn't an array of objects"],
    ['an empty array', '[]', 'The file is empty'],
    ['objects with no keys', '[{}, {}]', 'The file is empty'],
  ])('refuses %s', async (_, content, message) => {
    await expect(read(content)).rejects.toThrow(message)
  })

  it.each([
    ['a number', '[{"a": 1}, 2]', 2],
    ['an array', '[[1]]', 1],
    ['null', '[{"a": 1}, {"a": 2}, null]', 3],
  ])('refuses an array holding %s, naming its row', async (_, content, row) => {
    await expect(read(content)).rejects.toThrow(new ImportFileError(`Row ${row} isn't a JSON object`, row))
  })

  it('refuses a file over the limit before reading it', async () => {
    await expect(read('[{"a": 1}]', { maxBytes: 5 })).rejects.toThrow(new ImportFileError('This JSON file is over 50 MB. Import it as CSV instead.'))
    expect((await read('[{"a": 1}]', { maxBytes: 10 })).rows).toHaveLength(1)
  })

  it('refuses a file that is not UTF-8', async () => {
    const latin1 = new Uint8Array([...new TextEncoder().encode('[{"a": "Gr'), 0xfc, ...new TextEncoder().encode('n"}]')])
    await expect(read(latin1)).rejects.toThrow(new ImportFileError("This file isn't UTF-8 text"))
  })
})

describe('files the JSON writer makes', () => {
  it('read back to the values written', async () => {
    const columns: ExportColumn[] = [
      { name: 'id', category: 'integer' },
      { name: 'amount', category: 'numeric' },
      { name: 'ratio', category: 'float' },
      { name: 'ok', category: 'boolean' },
      { name: 'doc', category: 'json' },
      { name: 'note', category: 'text' },
    ]
    const written: (string | null)[][] = [
      ['1', '123456789012345678901234567890', '-0.5', 't', '{"a": [1, 2.50], "b": {"c": null}}', 'plain'],
      ['2', '-0', 'NaN', 'f', '[]', ''],
      ['3', null, 'Infinity', null, null, 'say "hi"\nline\ttab =1+2'],
    ]
    const writer = createWriter('json', columns)
    const bytes = Buffer.concat([writer.begin(), ...written.map((row) => writer.row(row)), writer.end()].map((part) => Buffer.from(part)))
    const { columns: names, rows } = await read(bytes)
    expect(names).toEqual(columns.map((c) => c.name))
    // booleans come back as Postgres reads them; JSON as compact text that means the same
    expect(rows.map((r) => r.values)).toEqual([
      ['1', '123456789012345678901234567890', '-0.5', 'true', '{"a":[1,2.50],"b":{"c":null}}', 'plain'],
      ['2', '-0', 'NaN', 'false', '[]', ''],
      ['3', null, 'Infinity', null, null, 'say "hi"\nline\ttab =1+2'],
    ])
  })
})
