import { randomBytes } from 'crypto'
import { readFile, writeFile } from 'fs/promises'
import path from 'path'

// The 32-byte key for the AES-256-GCM cipher that protects saved passwords and API keys.
// Same file and format as the browser version's keyfile cipher (base64 in secret.key).
const KEY_BYTES = 32
const PLAIN_KEY_FILE = 'secret.key'

export async function loadDataKey(dir: string): Promise<Buffer> {
  const file = path.join(dir, PLAIN_KEY_FILE)
  const existing = await readIfExists(file)
  if (existing !== undefined) return decodeKey(existing)
  try {
    await writeFile(file, randomBytes(KEY_BYTES).toString('base64'), { mode: 0o600, flag: 'wx' })
  } catch (err) {
    // Created by someone else between our read and write: use theirs
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
  }
  return decodeKey((await readIfExists(file))!)
}

function decodeKey(encoded: string): Buffer {
  const key = Buffer.from(encoded.trim(), 'base64')
  if (key.length !== KEY_BYTES) throw new Error(`${PLAIN_KEY_FILE} doesn't hold a ${KEY_BYTES}-byte key`)
  return key
}

async function readIfExists(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw err
  }
}
