import { existsSync } from 'fs'
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { findPgDump, majorFromVersionNum, pgDumpVersion, PgDumpNotFoundError } from '../server/lib/pg-tools'

let tmp: string
let calls: string

// A stand-in pg_dump: a shell script that answers --version and notes each run.
async function fakePgDump(file: string, version: string): Promise<string> {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, `#!/bin/sh\necho "${file}" >> "${calls}"\necho "pg_dump (PostgreSQL) ${version}"\n`)
  await chmod(file, 0o755)
  return file
}

async function runs(file: string): Promise<number> {
  if (!existsSync(calls)) return 0
  return (await readFile(calls, 'utf8')).split('\n').filter((line) => line === file).length
}

async function failure(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise
  } catch (err) {
    return err as Error
  }
  throw new Error('expected findPgDump to fail')
}

const APT = 'On Ubuntu or Debian: sudo apt install postgresql-common && sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh && sudo apt install postgresql-client-19. Or choose a pg_dump in Settings.'

describe.skipIf(process.platform === 'win32')('findPgDump', () => {
  let root: string
  let bundled: string

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'pgconsole-pg-tools-'))
    calls = path.join(tmp, 'calls')
    root = path.join(tmp, 'postgresql')
    await fakePgDump(path.join(root, '16', 'bin', 'pg_dump'), '16.4 (Ubuntu 16.4-1)')
    await fakePgDump(path.join(root, '18', 'bin', 'pg_dump'), '18.1')
    bundled = await fakePgDump(path.join(tmp, 'resources', 'pg', 'bin', 'pg_dump'), '17.2')
  })

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  const find = (serverMajor: number, options: { settingsPath?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {}) =>
    findPgDump({ serverMajor, bundledPath: bundled, roots: [root], env: { PATH: '' }, platform: 'linux', ...options })

  it('chooses the newest across the bundled and installed ones', async () => {
    expect(await find(17)).toEqual({ path: path.join(root, '18', 'bin', 'pg_dump'), version: '18.1', major: 18 })
    expect((await find(16)).major).toBe(18)
    expect((await find(18)).major).toBe(18)
  })

  it('never chooses one older than the server', async () => {
    await rm(path.join(root, '18'), { recursive: true })

    expect((await find(17)).path).toBe(bundled)
    expect(await failure(find(18))).toBeInstanceOf(PgDumpNotFoundError)
  })

  it('names the version needed and the commands when none fits', async () => {
    const err = await failure(find(19))

    expect(err).toBeInstanceOf(PgDumpNotFoundError)
    expect(err.message).toBe(`Dumping PostgreSQL 19 needs pg_dump 19 or newer. ${APT}`)
  })

  it('gives the same message when there is no pg_dump at all', async () => {
    const err = await failure(findPgDump({ serverMajor: 19, roots: [path.join(tmp, 'nowhere')], env: { PATH: '' }, platform: 'linux' }))

    expect(err.message).toBe(`Dumping PostgreSQL 19 needs pg_dump 19 or newer. ${APT}`)
  })

  it('points to Settings only, on Windows', async () => {
    const err = await failure(find(19, { platform: 'win32' }))

    expect(err.message).toBe('Dumping PostgreSQL 19 needs pg_dump 19 or newer. Choose a pg_dump in Settings.')
  })

  it('finds pg_dump.exe under the roots and on PATH, on Windows', async () => {
    const exe = await fakePgDump(path.join(tmp, 'win', 'PostgreSQL', '19', 'bin', 'pg_dump.exe'), '19.0')
    const onPath = await fakePgDump(path.join(tmp, 'tools', 'pg_dump.exe'), '20.1')

    expect((await findPgDump({ serverMajor: 19, roots: [path.join(tmp, 'win', 'PostgreSQL')], env: { PATH: '' }, platform: 'win32' })).path).toBe(exe)
    expect((await findPgDump({ serverMajor: 19, roots: [], env: { Path: `C:\\nothing;${path.dirname(onPath)}` }, platform: 'win32' })).path).toBe(onPath)
  })

  it('uses a suitable Settings path over a newer installed one', async () => {
    const settingsPath = await fakePgDump(path.join(tmp, 'chosen', 'pg_dump'), '17.0')

    expect(await find(16, { settingsPath })).toEqual({ path: settingsPath, version: '17.0', major: 17 })
  })

  it('falls back from a Settings path too old for the server', async () => {
    const settingsPath = await fakePgDump(path.join(tmp, 'chosen', 'pg_dump'), '15.8')

    expect((await find(16, { settingsPath })).major).toBe(18)
  })

  it('names the Settings path when none fits', async () => {
    const settingsPath = await fakePgDump(path.join(tmp, 'chosen', 'pg_dump'), '15.8')

    expect((await failure(find(19, { settingsPath }))).message)
      .toBe(`Dumping PostgreSQL 19 needs pg_dump 19 or newer. The pg_dump in Settings, ${settingsPath}, is version 15.8. ${APT}`)
    expect((await failure(find(19, { settingsPath: path.join(tmp, 'gone') }))).message)
      .toBe(`Dumping PostgreSQL 19 needs pg_dump 19 or newer. The pg_dump in Settings, ${path.join(tmp, 'gone')}, doesn't run. ${APT}`)
  })

  it("skips a file that isn't a pg_dump", async () => {
    const other = path.join(tmp, 'other', 'pg_dump')
    await mkdir(path.dirname(other))
    await writeFile(other, '#!/bin/sh\necho "pg_dump (EnterpriseDB) 99.0"\n')
    await chmod(other, 0o755)

    expect((await find(17, { env: { PATH: path.dirname(other) } })).major).toBe(18)
    expect(await pgDumpVersion(other)).toBeUndefined()
  })

  it('runs --version once per file, and again after the file changes', async () => {
    const pgDump = path.join(root, '18', 'bin', 'pg_dump')
    await find(17)
    await find(18)
    expect(await runs(pgDump)).toBe(1)

    const later = new Date(Date.now() + 60_000)
    await utimes(pgDump, later, later)
    await find(17)
    expect(await runs(pgDump)).toBe(2)
  })

  it("skips Debian's pg_wrapper on PATH, but not a real pg_dump there", async () => {
    const wrapper = await fakePgDump(path.join(tmp, 'share', 'pg_wrapper'), '99.0')
    const bin = path.join(tmp, 'bin')
    await mkdir(bin)
    await symlink(wrapper, path.join(bin, 'pg_dump'))
    const local = await fakePgDump(path.join(tmp, 'local', 'pg_dump'), '19.2')

    expect(await failure(find(19, { env: { PATH: bin } }))).toBeInstanceOf(PgDumpNotFoundError)
    expect((await find(19, { env: { PATH: `${bin}:${path.dirname(local)}` } })).path).toBe(local)
  })

  it('counts a file reached twice once', async () => {
    const link = path.join(tmp, 'linked')
    await mkdir(link)
    await symlink(path.join(root, '18', 'bin', 'pg_dump'), path.join(link, 'pg_dump'))

    expect((await find(17, { env: { PATH: link } })).path).toBe(path.join(root, '18', 'bin', 'pg_dump'))
  })
})

describe('majorFromVersionNum', () => {
  it.each([[190000, 19], [180007, 18], [160016, 16], [100023, 10], [90624, 9.6], [90224, 9.2]])('%i is PostgreSQL %d', (num, major) => {
    expect(majorFromVersionNum(num)).toBe(major)
  })
})

// The PostgreSQL client packages installed on this computer (PGDG's, on Ubuntu), if any.
const installed = [16, 17, 18, 19].filter((major) => existsSync(`/usr/lib/postgresql/${major}/bin/pg_dump`))

describe.skipIf(installed.length === 0)('the installed pg_dump', () => {
  it.each(installed)('finds pg_dump %i with its major version', async (major) => {
    expect((await pgDumpVersion(`/usr/lib/postgresql/${major}/bin/pg_dump`))?.major).toBe(major)
  })

  it('chooses the newest one for any server it can dump', async () => {
    const newest = installed[installed.length - 1]
    for (const major of installed) {
      expect(await findPgDump({ serverMajor: major })).toMatchObject({ path: `/usr/lib/postgresql/${newest}/bin/pg_dump`, major: newest })
    }
  })
})
