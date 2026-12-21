import { randomBytes } from 'crypto'
import { readFile, rename, unlink, writeFile } from 'fs/promises'
import path from 'path'

// The 32-byte key for the AES-256-GCM cipher that protects saved passwords and API keys.
// The desktop app keeps it wrapped by the OS (Electron safeStorage: DPAPI on Windows, the
// keyring on Linux) in secret.key.os. Without a keyring it uses the browser version's
// plain secret.key (base64, mode 0600).
const KEY_BYTES = 32
const PLAIN_KEY_FILE = 'secret.key'
const WRAPPED_KEY_FILE = 'secret.key.os'

// Electron's safeStorage, injected so this module runs without Electron in tests.
export interface OsEncryption {
  available(): Promise<boolean> // false on Linux without a keyring (basic_text)
  encrypt(plain: string): Promise<Buffer>
  decrypt(data: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>
}

export interface DataKeyResult {
  key: Buffer
  storage: 'os' | 'plain'
  warnings: string[] // for the log
}

const NO_KEYRING_WARNING =
  'No system keyring is available, so the key for saved passwords and API keys is stored ' +
  'unencrypted in secret.key, readable only by your user. Start or install a keyring ' +
  '(GNOME Keyring or KWallet) and restart pgconsole to protect it.'

export async function loadDataKey(dir: string, os: OsEncryption, now: () => Date = () => new Date()): Promise<DataKeyResult> {
  const plainPath = path.join(dir, PLAIN_KEY_FILE)
  const wrappedPath = path.join(dir, WRAPPED_KEY_FILE)
  const osAvailable = await os.available()
  const warnings: string[] = []

  const wrapped = await readIfExists(wrappedPath)
  if (wrapped !== undefined) {
    if (!osAvailable) {
      // The key exists but can't be opened right now. Leave everything as it is.
      throw new Error(
        "Your saved passwords are protected by the system keyring, which isn't available. " +
        'Start or unlock it (GNOME Keyring or KWallet), then open pgconsole again.'
      )
    }
    const key = await unwrap(os, wrapped, wrappedPath)
    if (key) {
      await removePlainCopy(plainPath, key)
      return { key, storage: 'os', warnings }
    }
    const aside = `${WRAPPED_KEY_FILE}.unreadable-${now().toISOString().replace(/[:.]/g, '-')}`
    await rename(wrappedPath, path.join(dir, aside))
    warnings.push(
      `${WRAPPED_KEY_FILE} couldn't be decrypted on this computer and was moved to ${aside}. ` +
      'Saved passwords and API keys need to be entered again.'
    )
  }

  const plain = await readIfExists(plainPath)
  const key = plain !== undefined ? decodeKey(plain) : randomBytes(KEY_BYTES)
  if (osAvailable) {
    // Write the wrapped key before removing the plain one, so a crash loses nothing.
    await writeWrapped(os, wrappedPath, key)
    if (plain !== undefined) await unlink(plainPath)
    return { key, storage: 'os', warnings }
  }
  if (plain === undefined) await writeFile(plainPath, key.toString('base64'), { mode: 0o600, flag: 'wx' })
  return { key, storage: 'plain', warnings: [...warnings, NO_KEYRING_WARNING] }
}

// The key, rewrapped if the OS asks; undefined if it can't be decrypted here.
async function unwrap(os: OsEncryption, wrapped: string, wrappedPath: string): Promise<Buffer | undefined> {
  let opened: { result: string; shouldReEncrypt: boolean }
  try {
    opened = await os.decrypt(Buffer.from(wrapped.trim(), 'base64'))
  } catch {
    return undefined
  }
  const key = decodeKey(opened.result)
  if (opened.shouldReEncrypt) await writeWrapped(os, wrappedPath, key)
  return key
}

// A plain copy is left only if a migration stopped between writing and deleting.
async function removePlainCopy(plainPath: string, key: Buffer): Promise<void> {
  const plain = await readIfExists(plainPath)
  if (plain !== undefined && Buffer.from(plain.trim(), 'base64').equals(key)) await unlink(plainPath)
}

async function writeWrapped(os: OsEncryption, wrappedPath: string, key: Buffer): Promise<void> {
  const encrypted = await os.encrypt(key.toString('base64'))
  const temp = `${wrappedPath}.tmp`
  await writeFile(temp, encrypted.toString('base64'), { mode: 0o600 })
  await rename(temp, wrappedPath)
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
