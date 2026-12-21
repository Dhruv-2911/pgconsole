import os from 'os'
import path from 'path'
import { randomBytes } from 'crypto'
import { mkdtemp, readFile, readdir, stat, writeFile } from 'fs/promises'
import { describe, it, expect } from 'vitest'
import { loadDataKey, type OsEncryption } from '../desktop/data-key'
import { createKeyfileCipher } from '../server/lib/settings/secrets'

// Stands in for Electron safeStorage. Ciphertext is "<generation>:<plain>", with the
// generation counting across all fakes so tests can see rewrapping; "broken" makes every
// decrypt fail, as on another machine.
let generation = 1
function fakeOs({ available = true, shouldReEncrypt = false, broken = false } = {}) {
  const os: OsEncryption = {
    available: async () => available,
    encrypt: async (plain) => Buffer.from(`${generation++}:${plain}`),
    decrypt: async (data) => {
      const [, plain] = data.toString().split(':')
      if (broken || plain === undefined) throw new Error('Error while decrypting the ciphertext')
      return { result: plain, shouldReEncrypt }
    },
  }
  return os
}

const tempDir = () => mkdtemp(path.join(os.tmpdir(), 'pgc-datakey-'))
const files = async (dir: string) => (await readdir(dir)).sort()
// Windows has no POSIX file modes: stat reports 0o666 for any writable file.
const expectOwnerOnly = async (file: string) => {
  if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600)
}
const writePlainKey = (dir: string, key: Buffer) => writeFile(path.join(dir, 'secret.key'), key.toString('base64'), { mode: 0o600 })

describe('loadDataKey', () => {
  it('creates an OS-wrapped key when none exists', async () => {
    const dir = await tempDir()
    const result = await loadDataKey(dir, fakeOs())
    expect(result.key).toHaveLength(32)
    expect(result.storage).toBe('os')
    expect(result.warnings).toEqual([])
    expect(await files(dir)).toEqual(['secret.key.os'])
    await expectOwnerOnly(path.join(dir, 'secret.key.os'))
  })

  it('returns the same key on the next start', async () => {
    const dir = await tempDir()
    const first = await loadDataKey(dir, fakeOs())
    const before = await readFile(path.join(dir, 'secret.key.os'), 'utf8')
    const second = await loadDataKey(dir, fakeOs())
    expect(second.key.equals(first.key)).toBe(true)
    expect(await readFile(path.join(dir, 'secret.key.os'), 'utf8')).toBe(before)
  })

  it('migrates a plain key, keeps secrets readable and removes the plain file', async () => {
    const dir = await tempDir()
    const plainKey = randomBytes(32)
    await writePlainKey(dir, plainKey)
    const savedPassword = createKeyfileCipher(plainKey).encrypt('pgc-user-pw')

    const result = await loadDataKey(dir, fakeOs())

    expect(result.storage).toBe('os')
    expect(result.key.equals(plainKey)).toBe(true)
    expect(createKeyfileCipher(result.key).decrypt(savedPassword)).toBe('pgc-user-pw')
    expect(await files(dir)).toEqual(['secret.key.os'])
  })

  it('rewraps the key when the OS asks for it', async () => {
    const dir = await tempDir()
    const first = await loadDataKey(dir, fakeOs())
    const before = await readFile(path.join(dir, 'secret.key.os'), 'utf8')
    const second = await loadDataKey(dir, fakeOs({ shouldReEncrypt: true }))
    expect(second.key.equals(first.key)).toBe(true)
    expect(await readFile(path.join(dir, 'secret.key.os'), 'utf8')).not.toBe(before)
    expect((await loadDataKey(dir, fakeOs())).key.equals(first.key)).toBe(true)
  })

  it('moves an undecryptable wrapped key aside and starts a new one', async () => {
    const dir = await tempDir()
    const first = await loadDataKey(dir, fakeOs())
    const result = await loadDataKey(dir, fakeOs({ broken: true }), () => new Date('2026-12-21T10:00:00Z'))
    expect(result.key.equals(first.key)).toBe(false)
    expect(result.storage).toBe('os')
    expect(await files(dir)).toEqual(['secret.key.os', 'secret.key.os.unreadable-2026-12-21T10-00-00-000Z'])
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0]).toContain('entered again')
  })

  it('falls back to a plain key with a warning when the OS has no keyring', async () => {
    const dir = await tempDir()
    const result = await loadDataKey(dir, fakeOs({ available: false }))
    expect(result.storage).toBe('plain')
    expect(await files(dir)).toEqual(['secret.key'])
    await expectOwnerOnly(path.join(dir, 'secret.key'))
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0]).toContain('No system keyring')
  })

  it('keeps using an existing plain key when the OS has no keyring', async () => {
    const dir = await tempDir()
    const plainKey = randomBytes(32)
    await writePlainKey(dir, plainKey)
    const result = await loadDataKey(dir, fakeOs({ available: false }))
    expect(result.key.equals(plainKey)).toBe(true)
    expect(result.storage).toBe('plain')
    expect(await files(dir)).toEqual(['secret.key'])
  })

  it('refuses to start, without touching the wrapped key, when the keyring is unavailable', async () => {
    const dir = await tempDir()
    await loadDataKey(dir, fakeOs())
    const before = await readFile(path.join(dir, 'secret.key.os'), 'utf8')
    await expect(loadDataKey(dir, fakeOs({ available: false }))).rejects.toThrow('system keyring')
    expect(await files(dir)).toEqual(['secret.key.os'])
    expect(await readFile(path.join(dir, 'secret.key.os'), 'utf8')).toBe(before)
  })

  it('removes a plain key left behind by an interrupted migration', async () => {
    const dir = await tempDir()
    const plainKey = randomBytes(32)
    await writePlainKey(dir, plainKey)
    await loadDataKey(dir, fakeOs())
    await writePlainKey(dir, plainKey) // as if the delete had not happened
    const result = await loadDataKey(dir, fakeOs())
    expect(result.key.equals(plainKey)).toBe(true)
    expect(await files(dir)).toEqual(['secret.key.os'])
  })

  it('leaves a plain key alone when it holds a different key', async () => {
    const dir = await tempDir()
    await loadDataKey(dir, fakeOs())
    await writePlainKey(dir, randomBytes(32))
    await loadDataKey(dir, fakeOs())
    expect(await files(dir)).toEqual(['secret.key', 'secret.key.os'])
  })

  it('refuses a corrupt plain key instead of replacing it', async () => {
    const dir = await tempDir()
    await writeFile(path.join(dir, 'secret.key'), 'not a key')
    await expect(loadDataKey(dir, fakeOs())).rejects.toThrow("doesn't hold a 32-byte key")
    expect(await files(dir)).toEqual(['secret.key'])
  })
})
