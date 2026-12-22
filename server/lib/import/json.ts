import { readFile, stat } from 'fs/promises'
import { ImportFileError, type ImportRow, type ImportSource } from './types'

// JSON as Export writes it: one array of objects, read whole. Numbers keep the digits the
// file has, nested ones too, through JSON.parse's source text and JSON.rawJSON (Node 21+).

// Parsed whole, JSON takes about nine times its size in memory (the scale test measured a
// 51 MB file at 430 MB), so bigger files are refused with a hint to use CSV.
const JSON_MAX_MB = 50
export const JSON_MAX_BYTES = JSON_MAX_MB * 1024 * 1024

interface RawJson {
  readonly rawJSON: string
}
const Json = JSON as JSON & {
  rawJSON(text: string): RawJson
  isRawJSON(value: unknown): value is RawJson
}

const keepDigits = (_key: string, value: unknown, context?: { source?: string }) =>
  typeof value === 'number' && context?.source !== undefined ? Json.rawJSON(context.source) : value

function cell(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return value
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (Json.isRawJSON(value)) return value.rawJSON
  return JSON.stringify(value)
}

// The file's bytes are let go once decoded, so they aren't held while the text is parsed.
async function readText(filePath: string): Promise<string> {
  const bytes = await readFile(filePath)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes) // drops a byte-order mark
  } catch {
    throw new ImportFileError("This file isn't UTF-8 text")
  }
}

export async function readJson(filePath: string, options: { maxBytes?: number } = {}): Promise<ImportSource> {
  const { size } = await stat(filePath)
  if (size > (options.maxBytes ?? JSON_MAX_BYTES)) throw new ImportFileError(`This JSON file is over ${JSON_MAX_MB} MB. Import it as CSV instead.`)
  const text = await readText(filePath)
  let data: unknown
  try {
    data = JSON.parse(text, keepDigits)
  } catch (err) {
    throw new ImportFileError(`This file isn't valid JSON: ${(err as Error).message}`)
  }
  if (!Array.isArray(data)) throw new ImportFileError("This JSON file isn't an array of objects")

  // Keys in the order they first appear (JavaScript puts integer-like keys of one object first).
  const names = new Set<string>()
  data.forEach((item: unknown, i) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item) || Json.isRawJSON(item)) {
      throw new ImportFileError(`Row ${i + 1} isn't a JSON object`, i + 1)
    }
    for (const key of Object.keys(item)) names.add(key)
  })
  if (names.size === 0) throw new ImportFileError('The file is empty')
  const columns = [...names]
  const objects = data as Record<string, unknown>[]

  async function* rows(): AsyncGenerator<ImportRow> {
    for (let i = 0; i < objects.length; i++) {
      const item = objects[i]
      yield { row: i + 1, values: columns.map((key) => (Object.hasOwn(item, key) ? cell(item[key]) : null)) }
    }
  }
  return { columns, rows: rows() }
}
