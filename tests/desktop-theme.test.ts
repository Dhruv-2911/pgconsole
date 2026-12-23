import os from 'os'
import path from 'path'
import { mkdtemp, readFile, stat, writeFile } from 'fs/promises'
import { describe, it, expect } from 'vitest'
import { loadTheme, saveTheme } from '../desktop/theme'

const tempFile = async () => path.join(await mkdtemp(path.join(os.tmpdir(), 'pgconsole-theme-')), 'theme.json')

describe('the saved theme', () => {
  it('is System when nothing is saved yet', async () => {
    expect(await loadTheme(await tempFile())).toBe('system')
  })

  it.each(['system', 'light', 'dark'] as const)('keeps %s', async (theme) => {
    const file = await tempFile()
    saveTheme(file, theme)
    expect(await loadTheme(file)).toBe(theme)
  })

  it('writes {"theme": …}, readable only by the user', async () => {
    const file = await tempFile()
    saveTheme(file, 'dark')
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ theme: 'dark' })
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600)
  })

  it.each([
    ['not JSON', '{'],
    ['an unknown theme', '{"theme":"purple"}'],
    ['no theme', '{}'],
    ['an array', '["dark"]'],
    ['null', 'null'],
  ])('is System when the file holds %s', async (_, content) => {
    const file = await tempFile()
    await writeFile(file, content)
    expect(await loadTheme(file)).toBe('system')
  })
})
