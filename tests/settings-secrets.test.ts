import { mkdtemp, rm, stat, readFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import { randomBytes } from 'crypto'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { defaultDataDir, ensureDataDir } from '../server/lib/settings/data-dir'
import { createKeyfileCipher, loadKeyfileCipher, setSecretCipher, getSecretCipher } from '../server/lib/settings/secrets'

describe('defaultDataDir', () => {
  it('uses %APPDATA%\\pgconsole on Windows', () => {
    const dir = defaultDataDir('win32', { APPDATA: 'C:\\Users\\me\\AppData\\Roaming' }, 'C:\\Users\\me')

    expect(dir).toBe('C:\\Users\\me\\AppData\\Roaming\\pgconsole')
  })

  it('falls back to the home AppData\\Roaming folder on Windows when APPDATA is unset', () => {
    const dir = defaultDataDir('win32', {}, 'C:\\Users\\me')

    expect(dir).toBe('C:\\Users\\me\\AppData\\Roaming\\pgconsole')
  })

  it('uses ~/Library/Application Support/pgconsole on macOS', () => {
    const dir = defaultDataDir('darwin', {}, '/Users/me')

    expect(dir).toBe('/Users/me/Library/Application Support/pgconsole')
  })

  it('uses ~/.config/pgconsole on Linux by default', () => {
    const dir = defaultDataDir('linux', {}, '/home/me')

    expect(dir).toBe('/home/me/.config/pgconsole')
  })

  it('honours an absolute XDG_CONFIG_HOME on Linux', () => {
    const dir = defaultDataDir('linux', { XDG_CONFIG_HOME: '/xdg' }, '/home/me')

    expect(dir).toBe('/xdg/pgconsole')
  })

  it('ignores a relative XDG_CONFIG_HOME, as the XDG spec requires', () => {
    const dir = defaultDataDir('linux', { XDG_CONFIG_HOME: 'relative/dir' }, '/home/me')

    expect(dir).toBe('/home/me/.config/pgconsole')
  })
})

describe('data dir and key file on disk', () => {
  let tmp: string

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'pgconsole-secrets-'))
  })

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  it.skipIf(process.platform === 'win32')('ensureDataDir creates nested directories with mode 0700', async () => {
    const dir = path.join(tmp, 'a', 'b')

    await ensureDataDir(dir)

    expect((await stat(dir)).mode & 0o777).toBe(0o700)
  })

  it.skipIf(process.platform === 'win32')('loadKeyfileCipher creates secret.key with mode 0600 on first use', async () => {
    await loadKeyfileCipher(tmp)

    expect((await stat(path.join(tmp, 'secret.key'))).mode & 0o777).toBe(0o600)
  })

  it('loadKeyfileCipher reuses the existing key on the next start', async () => {
    const first = await loadKeyfileCipher(tmp)
    const keyBefore = await readFile(path.join(tmp, 'secret.key'), 'utf8')
    const encrypted = first.encrypt('hunter2')

    const second = await loadKeyfileCipher(tmp)

    expect(await readFile(path.join(tmp, 'secret.key'), 'utf8')).toBe(keyBefore)
    expect(second.decrypt(encrypted)).toBe('hunter2')
  })
})

describe('keyfile cipher', () => {
  const key = randomBytes(32)

  it('round-trips text, including non-ASCII', () => {
    const cipher = createKeyfileCipher(key)

    expect(cipher.decrypt(cipher.encrypt('pässwörd 🔑'))).toBe('pässwörd 🔑')
  })

  it('reports its id as keyfile', () => {
    expect(createKeyfileCipher(key).id).toBe('keyfile')
  })

  it('produces different ciphertext each time and never contains the plaintext', () => {
    const cipher = createKeyfileCipher(key)

    const a = cipher.encrypt('hunter2')
    const b = cipher.encrypt('hunter2')

    expect(a).not.toBe(b)
    expect(a).not.toContain('hunter2')
  })

  it('throws when the ciphertext has been tampered with', () => {
    const cipher = createKeyfileCipher(key)
    const [iv, tag, ct] = cipher.encrypt('hunter2').split('.')
    const flipped = Buffer.from(ct, 'base64')
    flipped[0] ^= 0xff

    expect(() => cipher.decrypt([iv, tag, flipped.toString('base64')].join('.'))).toThrow()
  })

  it('throws when decrypting with a different key', () => {
    const encrypted = createKeyfileCipher(key).encrypt('hunter2')

    expect(() => createKeyfileCipher(randomBytes(32)).decrypt(encrypted)).toThrow()
  })

  it('throws on a truncated authentication tag', () => {
    const cipher = createKeyfileCipher(key)
    const [iv, tag, ct] = cipher.encrypt('hunter2').split('.')
    const shortTag = Buffer.from(tag, 'base64').subarray(0, 4).toString('base64')

    expect(() => cipher.decrypt([iv, shortTag, ct].join('.'))).toThrow()
  })

  it('throws on malformed input', () => {
    expect(() => createKeyfileCipher(key).decrypt('not-a-secret')).toThrow('Malformed secret')
  })

  it('rejects keys that are not 32 bytes', () => {
    expect(() => createKeyfileCipher(randomBytes(16))).toThrow('32 bytes')
  })
})

describe('active cipher', () => {
  it('returns the cipher set by setSecretCipher', () => {
    const cipher = createKeyfileCipher(randomBytes(32))

    setSecretCipher(cipher)

    expect(getSecretCipher()).toBe(cipher)
  })
})
