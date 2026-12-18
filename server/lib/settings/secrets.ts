import { randomBytes, createCipheriv, createDecipheriv } from 'crypto'
import { readFile, writeFile } from 'fs/promises'
import path from 'path'

// Encrypts secrets (passwords, API keys) before they are written to settings.json.
export interface SecretCipher {
  readonly id: string                  // recorded as settings.json "cipher"
  encrypt(plaintext: string): string
  decrypt(ciphertext: string): string  // throws if it cannot decrypt
}

let activeCipher: SecretCipher | undefined

// The desktop app injects an OS-backed cipher (Electron safeStorage) here before
// initSettingsStore(). Without one, the store falls back to the keyfile cipher.
export function setSecretCipher(cipher: SecretCipher): void {
  activeCipher = cipher
}

export function getSecretCipher(): SecretCipher | undefined {
  return activeCipher
}

const KEY_FILE = 'secret.key'
const KEY_BYTES = 32
const IV_BYTES = 12
const TAG_BYTES = 16

// AES-256-GCM with a fixed key. Output: base64(iv).base64(tag).base64(ciphertext).
export function createKeyfileCipher(key: Buffer): SecretCipher {
  if (key.length !== KEY_BYTES) {
    throw new Error(`Secret key must be ${KEY_BYTES} bytes, got ${key.length}`)
  }
  return {
    id: 'keyfile',
    encrypt(plaintext: string): string {
      const iv = randomBytes(IV_BYTES)
      const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES })
      const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
      return [iv, cipher.getAuthTag(), ciphertext].map((b) => b.toString('base64')).join('.')
    },
    decrypt(encoded: string): string {
      const parts = encoded.split('.')
      if (parts.length !== 3) {
        throw new Error('Malformed secret')
      }
      const [iv, tag, ciphertext] = parts.map((p) => Buffer.from(p, 'base64'))
      // authTagLength makes Node reject truncated tags instead of accepting them
      const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES })
      decipher.setAuthTag(tag)
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
    },
  }
}

// Keyfile cipher backed by <dataDir>/secret.key, created (mode 0600) on first use.
// Protects settings.json against casual reading, not against someone who can read the data dir.
export async function loadKeyfileCipher(dataDir: string): Promise<SecretCipher> {
  const keyPath = path.join(dataDir, KEY_FILE)
  let encodedKey = await readKeyFile(keyPath)
  if (encodedKey === undefined) {
    try {
      await writeFile(keyPath, randomBytes(KEY_BYTES).toString('base64'), { mode: 0o600, flag: 'wx' })
    } catch (err) {
      // Another process created it between our read and write; use theirs
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    }
    encodedKey = await readKeyFile(keyPath)
  }
  return createKeyfileCipher(Buffer.from(encodedKey!.trim(), 'base64'))
}

async function readKeyFile(keyPath: string): Promise<string | undefined> {
  try {
    return await readFile(keyPath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw err
  }
}
