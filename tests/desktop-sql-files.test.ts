import os from 'os'
import path from 'path'
import { mkdtemp, readdir, readFile, stat, utimes, writeFile } from 'fs/promises'
import { describe, it, expect, vi } from 'vitest'
import {
  ChosenFiles,
  MAX_EDITOR_FILE_BYTES,
  changedOnDisk,
  readSqlFile,
  sqlFileActions,
  writeSqlFile,
  type SqlFileDialogs,
} from '../desktop/sql-file-io'

const tempDir = () => mkdtemp(path.join(os.tmpdir(), 'pgconsole-sql-files-'))
const BOM = Buffer.from([0xef, 0xbb, 0xbf])

async function fileWith(bytes: Buffer | string, name = 'orders.sql') {
  const file = path.join(await tempDir(), name)
  await writeFile(file, bytes)
  return file
}

describe('readSqlFile and writeSqlFile', () => {
  it.each([
    ['LF without a BOM', 'select 1;\nselect 2;\n', 'lf', false],
    ['CRLF without a BOM', 'select 1;\r\nselect 2;\r\n', 'crlf', false],
    ['LF with a BOM', '\ufeffselect 1;\nselect 2;\n', 'lf', true],
    ['CRLF with a BOM', '\ufeffselect 1;\r\nselect 2;\r\n', 'crlf', true],
    ['no line break', 'select 1;', 'lf', false],
  ] as const)('reads %s as LF text and writes it back byte for byte, apart from the edit', async (_name, original, eol, bom) => {
    const file = await fileWith(original)
    const read = await readSqlFile(file)
    expect(read).toMatchObject({ text: original.replace('\ufeff', '').replaceAll('\r\n', '\n'), eol, bom, size: Buffer.byteLength(original) })
    expect(read.mtimeMs).toBe((await stat(file)).mtimeMs)

    await writeSqlFile(file, read.text, read)
    expect(await readFile(file, 'utf8')).toBe(original)

    await writeSqlFile(file, read.text.replace('select 1', 'select 10'), read)
    expect(await readFile(file, 'utf8')).toBe(original.replace('select 1', 'select 10'))
  })

  it('takes the first line break for a file with mixed line endings, and writes it throughout', async () => {
    const crlfFirst = await readSqlFile(await fileWith('a;\r\nb;\nc;\r\n'))
    expect(crlfFirst).toMatchObject({ text: 'a;\nb;\nc;\n', eol: 'crlf' })
    const lfFirst = await readSqlFile(await fileWith('a;\nb;\r\nc;\n'))
    expect(lfFirst).toMatchObject({ text: 'a;\nb;\nc;\n', eol: 'lf' })

    const file = await fileWith('')
    await writeSqlFile(file, crlfFirst.text, crlfFirst)
    expect(await readFile(file, 'utf8')).toBe('a;\r\nb;\r\nc;\r\n')
  })

  it('keeps text that is not ASCII', async () => {
    const original = "select 'naïve ☕ 東京';\r\n"
    const file = await fileWith(original)
    const read = await readSqlFile(file)
    await writeSqlFile(file, read.text, read)
    expect(await readFile(file, 'utf8')).toBe(original)
  })

  it('opens a file of exactly 2 MB and refuses 2 MB + 1 byte', async () => {
    expect(MAX_EDITOR_FILE_BYTES).toBe(2 * 1024 * 1024)
    await expect(readSqlFile(await fileWith(Buffer.alloc(MAX_EDITOR_FILE_BYTES, 'a')))).resolves.toMatchObject({ size: MAX_EDITOR_FILE_BYTES })
    await expect(readSqlFile(await fileWith(Buffer.alloc(MAX_EDITOR_FILE_BYTES + 1, 'a')))).rejects.toThrow(
      'orders.sql is too big to open here. Use File → Run SQL File… for files over 2 MB.',
    )
  })

  it("refuses a file that isn't UTF-8", async () => {
    await expect(readSqlFile(await fileWith(Buffer.from([0x73, 0x65, 0x6c, 0xe9, 0x3b])))).rejects.toThrow("orders.sql isn't UTF-8 text")
    await expect(readSqlFile(await fileWith(Buffer.concat([BOM, Buffer.from([0xff, 0xfe])])))).rejects.toThrow("orders.sql isn't UTF-8 text")
  })

  it('leaves no .part file, returns the new mtime and size, and keeps the file mode', async () => {
    const file = await fileWith('select 1;\n')
    await import('fs/promises').then(({ chmod }) => chmod(file, 0o600))
    const written = await writeSqlFile(file, 'select 22;\n', { eol: 'crlf', bom: true })
    const now = await stat(file)
    expect(written).toEqual({ mtimeMs: now.mtimeMs, size: now.size })
    expect(now.size).toBe(3 + 'select 22;\r\n'.length)
    expect(await readdir(path.dirname(file))).toEqual(['orders.sql'])
    if (process.platform !== 'win32') expect(now.mode & 0o777).toBe(0o600)
  })

  it('creates a new file', async () => {
    const file = path.join(await tempDir(), 'new.sql')
    await writeSqlFile(file, 'select 1;\n', { eol: 'lf', bom: false })
    expect(await readFile(file, 'utf8')).toBe('select 1;\n')
  })

  it('removes the .part file when the write fails', async () => {
    const dir = await tempDir()
    const file = path.join(dir, 'gone', 'orders.sql')
    await expect(writeSqlFile(file, 'select 1;', { eol: 'lf', bom: false })).rejects.toThrow()
    expect(await readdir(dir)).toEqual([])
  })
})

describe('changedOnDisk', () => {
  it('sees a change in mtime or size, and not a file that is the same', async () => {
    const file = await fileWith('select 1;\n')
    const { mtimeMs, size } = await stat(file)
    expect(await changedOnDisk(file, { mtimeMs, size })).toBe(false)
    expect(await changedOnDisk(file, { mtimeMs, size: size + 1 })).toBe(true)
    await utimes(file, new Date(), new Date(mtimeMs + 5_000))
    expect(await changedOnDisk(file, { mtimeMs, size })).toBe(true)
  })

  it('does not count a deleted file as changed', async () => {
    const file = path.join(await tempDir(), 'deleted.sql')
    expect(await changedOnDisk(file, { mtimeMs: 1, size: 1 })).toBe(false)
  })
})

describe('ChosenFiles', () => {
  it('keeps the chosen paths in a new instance, readable only by the user', async () => {
    const list = path.join(await tempDir(), 'sql-files.json')
    const chosen = await ChosenFiles.load(list)
    expect(chosen.has('/tmp/a.sql')).toBe(false)
    await chosen.add('/tmp/a.sql')
    await chosen.add('/tmp/b.sql')
    await chosen.add('/tmp/a.sql')

    const again = await ChosenFiles.load(list)
    expect(again.has('/tmp/a.sql')).toBe(true)
    expect(again.has('/tmp/b.sql')).toBe(true)
    expect(again.has('/tmp/c.sql')).toBe(false)
    expect(JSON.parse(await readFile(list, 'utf8'))).toEqual({ files: [path.resolve('/tmp/a.sql'), path.resolve('/tmp/b.sql')] })
    expect(await readdir(path.dirname(list))).toEqual(['sql-files.json'])
    if (process.platform !== 'win32') expect((await stat(list)).mode & 0o777).toBe(0o600)
  })

  it('keeps every path added at the same time', async () => {
    const list = path.join(await tempDir(), 'sql-files.json')
    const chosen = await ChosenFiles.load(list)
    await Promise.all(['/tmp/1.sql', '/tmp/2.sql', '/tmp/3.sql'].map((p) => chosen.add(p)))
    const again = await ChosenFiles.load(list)
    expect(['/tmp/1.sql', '/tmp/2.sql', '/tmp/3.sql'].every((p) => again.has(p))).toBe(true)
  })

  it.each([['missing', null], ['not JSON', '{'], ['the wrong shape', '{"files":"x"}']])('starts empty when the list is %s', async (_name, content) => {
    const list = path.join(await tempDir(), 'sql-files.json')
    if (content !== null) await writeFile(list, content)
    const chosen = await ChosenFiles.load(list)
    expect(chosen.has('x')).toBe(false)
  })
})

describe('sqlFileActions', () => {
  async function setup(dialogs: Partial<SqlFileDialogs> = {}) {
    const dir = await tempDir()
    const chosen = await ChosenFiles.load(path.join(dir, 'sql-files.json'))
    const all: SqlFileDialogs = {
      open: vi.fn(async () => null),
      saveAs: vi.fn(async () => null),
      confirmOverwrite: vi.fn(async () => 'cancel' as const),
      ...dialogs,
    }
    return { dir, chosen, dialogs: all, actions: sqlFileActions({ chosen, dialogs: all, defaultFolder: () => dir }) }
  }

  it('opens the chosen file: its record and LF text, and the path joins the list', async () => {
    const file = await fileWith('\ufeffselect 1;\r\n')
    const { actions, chosen } = await setup({ open: async () => file })
    const opened = await actions.open()
    const { mtimeMs } = await stat(file)
    expect(opened).toEqual({ file: { path: file, name: 'orders.sql', eol: 'crlf', bom: true, mtimeMs, size: 14 }, text: 'select 1;\n' })
    expect(chosen.has(file)).toBe(true)
  })

  it('gives null when the Open dialog is closed, and a message for a refused file', async () => {
    expect(await (await setup()).actions.open()).toBeNull()
    const big = await fileWith(Buffer.alloc(MAX_EDITOR_FILE_BYTES + 1, 'a'), 'big.sql')
    const { actions, chosen } = await setup({ open: async () => big })
    expect(await actions.open()).toEqual({ error: 'big.sql is too big to open here. Use File → Run SQL File… for files over 2 MB.' })
    expect(chosen.has(big)).toBe(false)
  })

  it('saves to an opened file with its line endings and BOM', async () => {
    const file = await fileWith('\ufeffselect 1;\r\n')
    const { actions } = await setup({ open: async () => file })
    const opened = await actions.open()
    if (!opened || 'error' in opened) throw new Error('not opened')
    const saved = await actions.save(opened.file, 'select 2;\nselect 3;\n')
    expect(await readFile(file, 'utf8')).toBe('\ufeffselect 2;\r\nselect 3;\r\n')
    const now = await stat(file)
    expect(saved).toEqual({ ...opened.file, mtimeMs: now.mtimeMs, size: now.size })
  })

  it('refuses to write a path that was not chosen in a dialog, and leaves the file untouched', async () => {
    const file = await fileWith('select 1;\n')
    const { mtimeMs, size } = await stat(file)
    const { actions } = await setup()
    const result = await actions.save({ path: file, name: 'orders.sql', eol: 'lf', bom: false, mtimeMs, size }, 'drop table orders;')
    expect(result).toEqual({ error: "pgconsole saves only files chosen in its Open or Save dialog. Use File → Save As… to save orders.sql." })
    expect(await readFile(file, 'utf8')).toBe('select 1;\n')
  })

  it('refuses a request that is not a file record and text', async () => {
    const { actions } = await setup()
    await expect(actions.save({ path: 1 }, 'x')).rejects.toThrow('Not a file')
    await expect(actions.save(undefined, 'x')).rejects.toThrow('Not a file')
    await expect(actions.saveAs('a.sql', 42)).rejects.toThrow('Not text')
  })

  describe('when the file changed on disk', () => {
    async function changed(answer: 'overwrite' | 'save-as' | 'cancel', saveAsPath?: string) {
      const file = await fileWith('select 1;\n')
      const env = await setup({ open: async () => file, confirmOverwrite: vi.fn(async () => answer), saveAs: vi.fn(async () => saveAsPath ?? null) })
      const opened = await env.actions.open()
      if (!opened || 'error' in opened) throw new Error('not opened')
      await writeFile(file, 'select 1; -- changed elsewhere\n')
      return { ...env, file, opened, result: await env.actions.save(opened.file, 'select 2;\n') }
    }

    it('asks first; Overwrite writes the file', async () => {
      const { file, dialogs, result } = await changed('overwrite')
      expect(dialogs.confirmOverwrite).toHaveBeenCalledWith('orders.sql')
      expect(await readFile(file, 'utf8')).toBe('select 2;\n')
      expect(result).toMatchObject({ path: file, size: 10 })
    })

    it('Cancel leaves the file alone and gives null', async () => {
      const { file, result } = await changed('cancel')
      expect(result).toBeNull()
      expect(await readFile(file, 'utf8')).toBe('select 1; -- changed elsewhere\n')
    })

    it('Save As… saves to the new file instead, which joins the list', async () => {
      const other = path.join(await tempDir(), 'copy.sql')
      const { file, dialogs, chosen, result } = await changed('save-as', other)
      expect(dialogs.saveAs).toHaveBeenCalledWith(path.join(path.dirname(file), 'orders.sql'))
      expect(await readFile(file, 'utf8')).toBe('select 1; -- changed elsewhere\n')
      expect(await readFile(other, 'utf8')).toBe('select 2;\n')
      expect(result).toMatchObject({ path: other, name: 'copy.sql', eol: 'lf', bom: false })
      expect(chosen.has(other)).toBe(true)
    })
  })

  it("Save As keeps the tab's line endings and BOM, starts in the file's folder, and the new path joins the list", async () => {
    const file = await fileWith('\ufeffselect 1;\r\n')
    const target = path.join(await tempDir(), 'renamed.sql')
    const { actions, dialogs, chosen } = await setup({ open: async () => file, saveAs: vi.fn(async () => target) })
    const opened = await actions.open()
    if (!opened || 'error' in opened) throw new Error('not opened')
    const saved = await actions.saveAs('orders.sql', 'select 2;\n', opened.file)
    expect(dialogs.saveAs).toHaveBeenCalledWith(path.join(path.dirname(file), 'orders.sql'))
    expect(await readFile(target, 'utf8')).toBe('\ufeffselect 2;\r\n')
    expect(saved).toMatchObject({ path: target, name: 'renamed.sql', eol: 'crlf', bom: true })
    expect(chosen.has(target)).toBe(true)
  })

  it('Save As of a tab without a file writes LF without a BOM, from the default folder, under a plain file name', async () => {
    const { actions, dialogs, dir } = await setup()
    vi.mocked(dialogs.saveAs).mockResolvedValue(path.join(dir, 'SQL 1.sql'))
    const saved = await actions.saveAs('../../SQL 1.sql', 'select 1;\nselect 2;\n')
    expect(dialogs.saveAs).toHaveBeenCalledWith(path.join(dir, 'SQL 1.sql'))
    expect(await readFile(path.join(dir, 'SQL 1.sql'), 'utf8')).toBe('select 1;\nselect 2;\n')
    expect(saved).toMatchObject({ name: 'SQL 1.sql', eol: 'lf', bom: false })
  })

  it("Save As doesn't start in the folder of a path that was not chosen", async () => {
    const { actions, dialogs, dir } = await setup()
    await actions.saveAs('x.sql', 'select 1;', { path: '/etc/secret/x.sql', name: 'x.sql', eol: 'lf', bom: false, mtimeMs: 1, size: 1 })
    expect(dialogs.saveAs).toHaveBeenCalledWith(path.join(dir, 'x.sql'))
  })

  it('gives null when the Save dialog is closed, and a message when the write fails', async () => {
    const { actions, dialogs, dir } = await setup()
    expect(await actions.saveAs('a.sql', 'select 1;')).toBeNull()
    vi.mocked(dialogs.saveAs).mockResolvedValue(path.join(dir, 'missing-folder', 'a.sql'))
    const failed = await actions.saveAs('a.sql', 'select 1;')
    expect(failed).toMatchObject({ error: expect.stringContaining("Couldn't save a.sql: ") })
  })
})
