import os from 'os'
import path from 'path'
import { mkdtemp, readFile, stat, writeFile } from 'fs/promises'
import { describe, it, expect } from 'vitest'
import {
  DEFAULT_UPDATE_STATE,
  canSelfUpdate,
  installFailure,
  loadUpdateState,
  remindLater,
  saveUpdateState,
  shouldCheckAtStartup,
  updatePrompt,
} from '../desktop/update-policy'

const NOW = new Date('2026-12-21T10:00:00Z')
const DAY = 24 * 60 * 60 * 1000

describe('canSelfUpdate', () => {
  it.each([
    [{ platform: 'win32', packaged: true }, true],
    [{ platform: 'win32', packaged: false }, false], // electron . on Windows
    [{ platform: 'linux', packaged: true, packageType: 'deb' }, true],
    [{ platform: 'linux', packaged: true, packageType: 'deb\n' }, true], // as electron-builder writes it
    [{ platform: 'linux', packaged: true }, false], // a folder build has no package-type
    [{ platform: 'linux', packaged: true, packageType: 'rpm' }, false],
    [{ platform: 'linux', packaged: false, packageType: 'deb' }, false],
    [{ platform: 'darwin', packaged: true }, false],
  ])('%o → %s', (copy, expected) => {
    expect(canSelfUpdate(copy)).toBe(expected)
  })
})

describe('startup check and Remind me later', () => {
  it('checks at startup by default', () => {
    expect(shouldCheckAtStartup(DEFAULT_UPDATE_STATE, NOW)).toBe(true)
  })

  it('never checks at startup when the setting is off', () => {
    expect(shouldCheckAtStartup({ checkAtStartup: false, remindAfter: null }, NOW)).toBe(false)
  })

  it('Remind me later skips startup checks for 7 days, then checks again', () => {
    const later = remindLater(DEFAULT_UPDATE_STATE, NOW)

    expect(later).toEqual({ checkAtStartup: true, remindAfter: new Date(NOW.getTime() + 7 * DAY).toISOString() })
    expect(shouldCheckAtStartup(later, new Date(NOW.getTime() + DAY))).toBe(false)
    expect(shouldCheckAtStartup(later, new Date(NOW.getTime() + 7 * DAY - 1))).toBe(false)
    expect(shouldCheckAtStartup(later, new Date(NOW.getTime() + 7 * DAY))).toBe(true)
  })

  it('keeps the setting when reminding later', () => {
    expect(remindLater({ checkAtStartup: false, remindAfter: null }, NOW).checkAtStartup).toBe(false)
  })
})

describe('updates.json', () => {
  async function folder() {
    return mkdtemp(path.join(os.tmpdir(), 'pgconsole-updates-'))
  }

  it('round-trips the setting and the reminder, readable only by its owner', async () => {
    const file = path.join(await folder(), 'updates.json')
    const state = remindLater({ checkAtStartup: false, remindAfter: null }, NOW)

    saveUpdateState(file, state)

    expect(await loadUpdateState(file)).toEqual(state)
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(state)
  })

  it.each([
    ['missing', undefined],
    ['not JSON', '{oops'],
    ['not an object', '[1, 2]'],
    ['wrong types', '{"checkAtStartup": "no", "remindAfter": 5}'],
  ])('uses the defaults when the file is %s', async (_name, content) => {
    const file = path.join(await folder(), 'updates.json')
    if (content !== undefined) await writeFile(file, content)

    expect(await loadUpdateState(file)).toEqual(DEFAULT_UPDATE_STATE)
  })

  it('keeps a valid setting when the reminder is not a date', async () => {
    const file = path.join(await folder(), 'updates.json')
    await writeFile(file, '{"checkAtStartup": false, "remindAfter": "someday"}')

    expect(await loadUpdateState(file)).toEqual({ checkAtStartup: false, remindAfter: null })
  })
})

describe('updatePrompt', () => {
  it('names both versions and the download size, with Install first', () => {
    const prompt = updatePrompt({ current: '0.3.0', next: '0.3.1', sizeBytes: 126 * 1024 * 1024, platform: 'win32' })

    expect(prompt).toEqual({
      title: 'Update available',
      message: 'pgconsole 0.3.1 is available',
      detail: 'You have 0.3.0. Install downloads it (126 MB) and restarts pgconsole.',
      buttons: ['Install', 'Remind me later'],
    })
  })

  it('says on Linux that installing asks for the password', () => {
    const prompt = updatePrompt({ current: '0.3.0', next: '0.3.1', sizeBytes: 107 * 1024 * 1024, platform: 'linux' })

    expect(prompt.detail).toBe(
      'You have 0.3.0. Install downloads it (107 MB) and restarts pgconsole. Installing it asks for your password.',
    )
  })

  it('leaves the size out when the release does not give it', () => {
    expect(updatePrompt({ current: '0.3.0', next: '0.3.1', platform: 'win32' }).detail).toBe(
      'You have 0.3.0. Install downloads it and restarts pgconsole.',
    )
  })
})

describe('installFailure', () => {
  it('says on Linux that the prompt could not be shown when the password request fails at once', () => {
    expect(installFailure({ platform: 'linux', elapsedMs: 70, error: 'Command pkexec exited with code 126' })).toEqual({
      reason: "The password prompt couldn't be shown. Close any open menus, then click Try Again.",
      buttons: ['Try Again', 'Later'],
    })
  })

  it('says on Linux that the prompt was cancelled or installing failed when it took a person\'s time', () => {
    expect(installFailure({ platform: 'linux', elapsedMs: 4_000, error: 'Command pkexec exited with code 126' })).toEqual({
      reason: 'The password prompt was cancelled, or installing failed.',
      buttons: ['Try Again', 'Later'],
    })
  })

  it('counts one second as a person\'s time', () => {
    expect(installFailure({ platform: 'linux', elapsedMs: 1_000, error: 'x' }).reason).toBe(
      'The password prompt was cancelled, or installing failed.',
    )
  })

  it('gives the error on Windows, with OK only', () => {
    expect(installFailure({ platform: 'win32', elapsedMs: 70, error: 'spawn EACCES' })).toEqual({
      reason: 'Installing failed: spawn EACCES',
      buttons: ['OK'],
    })
  })
})
