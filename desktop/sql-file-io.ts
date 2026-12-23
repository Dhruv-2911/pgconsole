import { open, readFile, rename, rm, stat, writeFile } from 'fs/promises'
import path from 'path'
import type { SqlFile, SqlFileError } from '../src/lib/desktop'

// Editor files (SPEC-sql-files.md, "Editor files"): reading and writing them, and the list of
// files chosen in an Open or Save dialog, the only ones this process writes. No Electron here:
// sql-files.ts shows the dialogs and handles the page's calls.

// Tabs live in the page's storage (about 5 MB for every tab), so bigger files are run instead.
export const MAX_EDITOR_FILE_BYTES = 2 * 1024 * 1024

type Eol = SqlFile['eol']
type Written = Pick<SqlFile, 'mtimeMs' | 'size'>

class Refused extends Error {}

// The text with LF line endings; eol is the file's first line break (Save writes it throughout).
export async function readSqlFile(filePath: string): Promise<Written & { text: string; eol: Eol; bom: boolean }> {
  const name = path.basename(filePath)
  const handle = await open(filePath, 'r')
  try {
    const { mtimeMs, size } = await handle.stat()
    if (size > MAX_EDITOR_FILE_BYTES) {
      throw new Refused(`${name} is too big to open here. Use File → Run SQL File… for files over 2 MB.`)
    }
    const bytes = await handle.readFile()
    const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bom ? bytes.subarray(3) : bytes)
    } catch {
      throw new Refused(`${name} isn't UTF-8 text`)
    }
    const firstBreak = text.indexOf('\n')
    const eol: Eol = firstBreak > 0 && text[firstBreak - 1] === '\r' ? 'crlf' : 'lf'
    return { text: text.replaceAll('\r\n', '\n'), eol, bom, mtimeMs, size }
  } finally {
    await handle.close()
  }
}

// Writes <file>.part and renames it over the file, so a failed write never leaves half a file.
export async function writeSqlFile(filePath: string, text: string, format: { eol: Eol; bom: boolean }): Promise<Written> {
  const lf = text.replaceAll('\r\n', '\n')
  const data = (format.bom ? '\ufeff' : '') + (format.eol === 'crlf' ? lf.replaceAll('\n', '\r\n') : lf)
  const part = `${filePath}.part`
  const mode = await stat(filePath).then((s) => s.mode, () => undefined) // keep the file's permissions
  try {
    await writeFile(part, data, { mode })
    await rename(part, filePath)
  } catch (err) {
    await rm(part, { force: true })
    throw err
  }
  const { mtimeMs, size } = await stat(filePath)
  return { mtimeMs, size }
}

// Whether the file changed since it was opened or saved. A deleted file hasn't: Save writes it again.
export async function changedOnDisk(filePath: string, expected: Written): Promise<boolean> {
  try {
    const { mtimeMs, size } = await stat(filePath)
    return mtimeMs !== expected.mtimeMs || size !== expected.size
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw err
  }
}

// The files chosen in an Open or Save dialog, kept in <data>/sql-files.json so Save still works
// after a restart.
export class ChosenFiles {
  private saving = Promise.resolve()

  private constructor(private readonly file: string, private readonly paths: Set<string>) {}

  static async load(file: string): Promise<ChosenFiles> {
    let files: unknown
    try {
      files = (JSON.parse(await readFile(file, 'utf8')) as { files?: unknown } | null)?.files
    } catch {
      // missing or corrupt: nothing chosen yet
    }
    const valid = Array.isArray(files) ? files.filter((p): p is string => typeof p === 'string') : []
    return new ChosenFiles(file, new Set(valid))
  }

  has(filePath: string): boolean {
    return this.paths.has(path.resolve(filePath))
  }

  // Written atomically, one write at a time.
  add(filePath: string): Promise<void> {
    const resolved = path.resolve(filePath)
    if (!this.paths.has(resolved)) {
      this.paths.add(resolved)
      const json = JSON.stringify({ files: [...this.paths] })
      this.saving = this.saving.catch(() => undefined).then(async () => {
        const temp = `${this.file}.tmp`
        await writeFile(temp, json, { mode: 0o600 })
        await rename(temp, this.file)
      })
    }
    return this.saving
  }
}

export interface SqlFileDialogs {
  open(): Promise<string | null>
  saveAs(defaultPath: string): Promise<string | null>
  confirmOverwrite(name: string): Promise<'overwrite' | 'save-as' | 'cancel'>
}

// What the page's openSqlFile, saveSqlFile and saveSqlFileAs do. Their arguments come from the
// page, so they're checked here.
export function sqlFileActions({ chosen, dialogs, defaultFolder }: { chosen: ChosenFiles; dialogs: SqlFileDialogs; defaultFolder: () => string }) {
  async function write(filePath: string, text: string, format: { eol: Eol; bom: boolean }): Promise<SqlFile | SqlFileError> {
    const name = path.basename(filePath)
    try {
      return { path: filePath, name, eol: format.eol, bom: format.bom, ...(await writeSqlFile(filePath, text, format)) }
    } catch (err) {
      return { error: `Couldn't save ${name}: ${(err as Error).message}` }
    }
  }

  async function saveAs(suggestedName: unknown, text: unknown, file?: unknown): Promise<SqlFile | SqlFileError | null> {
    const content = asText(text)
    const current = file === undefined ? undefined : asSqlFile(file)
    const folder = current && chosen.has(current.path) ? path.dirname(current.path) : defaultFolder()
    const name = typeof suggestedName === 'string' ? path.basename(suggestedName) : ''
    const filePath = await dialogs.saveAs(path.join(folder, name || 'query.sql'))
    if (!filePath) return null
    await chosen.add(filePath)
    return write(filePath, content, current ?? { eol: 'lf', bom: false })
  }

  return {
    async open(): Promise<{ file: SqlFile; text: string } | SqlFileError | null> {
      const filePath = await dialogs.open()
      if (!filePath) return null
      let read: Awaited<ReturnType<typeof readSqlFile>>
      try {
        read = await readSqlFile(filePath)
      } catch (err) {
        if (err instanceof Refused) return { error: err.message }
        return { error: `Couldn't open ${path.basename(filePath)}: ${(err as Error).message}` }
      }
      await chosen.add(filePath)
      const { text, ...format } = read
      return { file: { path: filePath, name: path.basename(filePath), ...format }, text }
    },

    async save(file: unknown, text: unknown): Promise<SqlFile | SqlFileError | null> {
      const current = asSqlFile(file)
      const content = asText(text)
      if (!chosen.has(current.path)) {
        return { error: `pgconsole saves only files chosen in its Open or Save dialog. Use File → Save As… to save ${current.name}.` }
      }
      if (await changedOnDisk(current.path, current)) {
        const answer = await dialogs.confirmOverwrite(current.name)
        if (answer === 'cancel') return null
        if (answer === 'save-as') return saveAs(current.name, content, current)
      }
      return write(current.path, content, current)
    },

    saveAs,
  }
}

function asText(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Not text')
  return value
}

function asSqlFile(value: unknown): SqlFile {
  const { path: filePath, eol, bom, mtimeMs, size } = (value ?? {}) as Record<string, unknown>
  if (
    typeof filePath !== 'string' || !path.isAbsolute(filePath) || (eol !== 'lf' && eol !== 'crlf') ||
    typeof bom !== 'boolean' || typeof mtimeMs !== 'number' || typeof size !== 'number'
  ) {
    throw new Error('Not a file')
  }
  return { path: filePath, name: path.basename(filePath), eol, bom, mtimeMs, size }
}
