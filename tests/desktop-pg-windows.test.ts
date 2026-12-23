import { createHash } from 'crypto'
import { existsSync, readFileSync } from 'fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'fs/promises'
import { createServer, type Server } from 'http'
import os from 'os'
import path from 'path'
import { zipSync } from 'fflate'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
// @ts-expect-error: a plain .mjs script, without types
import { fetchPgWindows } from '../scripts/fetch-pg-windows.mjs'
// @ts-expect-error: a plain .mjs script, without types
import { missingImports, parseDependents } from '../scripts/check-pg-windows-deps.mjs'

const root = path.join(__dirname, '..')
const bytes = (text: string) => new TextEncoder().encode(text)
const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')

// A stand-in for EDB's zip: what the listed files need, and some they don't.
const zip = zipSync({
  'pgsql/bin/pg_dump.exe': bytes('MZ pg_dump'),
  'pgsql/bin/libpq.dll': bytes('MZ libpq'),
  'pgsql/bin/libintl-9.dll': bytes('MZ libintl'),
  'pgsql/bin/psql.exe': bytes('MZ psql'),
  'pgsql/bin/libxml2.dll': bytes('MZ libxml2'),
  'pgsql/doc/README': bytes('docs'),
})

describe('fetch-pg-windows', () => {
  let tmp: string
  let server: Server
  let requests: number
  let url: string

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'pgconsole-pg-windows-'))
    requests = 0
    server = createServer((_req, res) => {
      requests++
      res.writeHead(200, { 'content-type': 'application/zip' }).end(zip)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}/postgresql-19.0-4-windows-x64-binaries.zip`
    await mkdir(path.join(tmp, 'licenses'))
    await writeFile(path.join(tmp, 'licenses', 'README.txt'), 'readme')
    await writeFile(path.join(tmp, 'licenses', 'PostgreSQL.txt'), 'postgresql licence')
    await writeFile(path.join(tmp, 'licenses', 'unlisted.txt'), 'not listed')
  })

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve))
    await rm(tmp, { recursive: true, force: true })
  })

  async function fetchWith(spec: Record<string, unknown>) {
    const config = path.join(tmp, 'pg-windows.json')
    await writeFile(config, JSON.stringify({
      url,
      sha256: sha256(zip),
      bin: ['pgsql/bin/pg_dump.exe', 'pgsql/bin/libpq.dll', 'pgsql/bin/libintl-9.dll'],
      licenses: ['README.txt', 'PostgreSQL.txt'],
      ...spec,
    }))
    const log: string[] = []
    await fetchPgWindows({ config, cacheDir: path.join(tmp, 'cache'), outDir: path.join(tmp, 'out'), licensesDir: path.join(tmp, 'licenses'), log: (line: string) => log.push(line) })
    return log
  }

  async function failure(promise: Promise<unknown>): Promise<Error> {
    try {
      await promise
    } catch (err) {
      return err as Error
    }
    throw new Error('expected the fetch to fail')
  }

  it('extracts exactly the listed files and licences', async () => {
    const log = await fetchWith({})

    expect((await readdir(path.join(tmp, 'out', 'bin'))).sort()).toEqual(['libintl-9.dll', 'libpq.dll', 'pg_dump.exe'])
    expect(await readFile(path.join(tmp, 'out', 'bin', 'pg_dump.exe'), 'utf8')).toBe('MZ pg_dump')
    expect((await readdir(path.join(tmp, 'out', 'licenses'))).sort()).toEqual(['PostgreSQL.txt', 'README.txt'])
    expect(log).toContain(`SHA-256 ${sha256(zip)}`)
    // What else the zip's bin folder has, for choosing the files.
    expect(log).toContain('In pgsql/bin: libintl-9.dll, libpq.dll, libxml2.dll, pg_dump.exe, psql.exe')
  })

  it('refuses a SHA-256 mismatch, and extracts and keeps nothing', async () => {
    const err = await failure(fetchWith({ sha256: 'a'.repeat(64) }))

    expect(err.message).toBe(`${url} has SHA-256 ${sha256(zip)}, not the pinned ${'a'.repeat(64)}. Nothing was extracted.`)
    expect(existsSync(path.join(tmp, 'out'))).toBe(false)
    expect(await readdir(path.join(tmp, 'cache')).catch(() => [])).toEqual([])
  })

  it("prints the download's SHA-256 while none is pinned", async () => {
    const err = await failure(fetchWith({ sha256: 'PIN_ME' }))

    expect(err.message).toBe(`scripts/pg-windows.json doesn't pin the zip's SHA-256 yet. This download's is ${sha256(zip)}. Nothing was extracted.`)
    expect(existsSync(path.join(tmp, 'out'))).toBe(false)
  })

  it("doesn't download a cached zip again", async () => {
    await fetchWith({})
    const log = await fetchWith({})

    expect(requests).toBe(1)
    expect(log).toContain('Using the cached postgresql-19.0-4-windows-x64-binaries.zip')
    expect((await readdir(path.join(tmp, 'out', 'bin'))).sort()).toEqual(['libintl-9.dll', 'libpq.dll', 'pg_dump.exe'])
  })

  it('downloads again when the cached zip has another SHA-256', async () => {
    await mkdir(path.join(tmp, 'cache'))
    await writeFile(path.join(tmp, 'cache', 'postgresql-19.0-4-windows-x64-binaries.zip'), 'an older zip')

    await fetchWith({})

    expect(requests).toBe(1)
    expect(sha256(await readFile(path.join(tmp, 'cache', 'postgresql-19.0-4-windows-x64-binaries.zip')))).toBe(sha256(zip))
  })

  it("names a listed file the zip doesn't have, and extracts nothing", async () => {
    const err = await failure(fetchWith({ bin: ['pgsql/bin/pg_dump.exe', 'pgsql/bin/libwinpthread-1.dll'] }))

    expect(err.message).toBe('Not in the zip: pgsql/bin/libwinpthread-1.dll')
    expect(existsSync(path.join(tmp, 'out'))).toBe(false)
  })
})

// dumpbin /dependents, as Visual Studio 2022's prints it.
const DUMPBIN_PG_DUMP = `Microsoft (R) COFF/PE Dumper Version 14.44.35211.0
Copyright (C) Microsoft Corporation.  All rights reserved.


Dump of file C:\\a\\build\\pg-win\\bin\\pg_dump.exe

File Type: EXECUTABLE IMAGE

  Image has the following dependencies:

    libpq.dll
    libintl-9.dll
    zlib1.dll
    KERNEL32.dll
    VCRUNTIME140.dll
    api-ms-win-crt-runtime-l1-1-0.dll
    api-ms-win-crt-stdio-l1-1-0.dll

  Image has the following delay load dependencies:

    WS2_32.dll

  Summary

        3000 .data
        1000 .pdata
`

describe('check-pg-windows-deps', () => {
  it("reads dumpbin's dependencies, delay-loaded ones too", () => {
    expect(parseDependents(DUMPBIN_PG_DUMP)).toEqual([
      'libpq.dll', 'libintl-9.dll', 'zlib1.dll', 'KERNEL32.dll', 'VCRUNTIME140.dll',
      'api-ms-win-crt-runtime-l1-1-0.dll', 'api-ms-win-crt-stdio-l1-1-0.dll', 'WS2_32.dll',
    ])
  })

  it('passes when every import is bundled or part of Windows', () => {
    expect(missingImports({
      'pg_dump.exe': ['libpq.dll', 'KERNEL32.dll', 'api-ms-win-crt-heap-l1-1-0.dll', 'WS2_32.dll'],
      'libpq.dll': ['LIBSSL-3-X64.dll', 'Secur32.dll', 'SHELL32.dll', 'WLDAP32.dll', 'ADVAPI32.dll', 'msvcrt.dll'],
      'libssl-3-x64.dll': ['CRYPT32.dll', 'bcrypt.dll', 'USER32.dll', 'ucrtbase.dll'],
    })).toEqual([])
  })

  it('names each DLL that is neither, and what imports it', () => {
    expect(missingImports({
      'pg_dump.exe': parseDependents(DUMPBIN_PG_DUMP),
      'libpq.dll': ['KERNEL32.dll', 'VCRUNTIME140.dll'],
      'libintl-9.dll': ['libiconv-2.dll', 'libwinpthread-1.dll'],
    })).toEqual([
      { file: 'pg_dump.exe', dll: 'zlib1.dll' },
      { file: 'pg_dump.exe', dll: 'VCRUNTIME140.dll' },
      { file: 'libpq.dll', dll: 'VCRUNTIME140.dll' },
      { file: 'libintl-9.dll', dll: 'libiconv-2.dll' },
      { file: 'libintl-9.dll', dll: 'libwinpthread-1.dll' },
    ])
  })
})

describe('scripts/pg-windows.json', () => {
  const spec = JSON.parse(readFileSync(path.join(root, 'scripts', 'pg-windows.json'), 'utf8')) as {
    url: string; bin: string[]; licenses: string[]; lgpl: { file: string; version: string; source: string }[]
  }
  const readme = readFileSync(path.join(root, 'build', 'pg-licenses', 'README.txt'), 'utf8')

  it("takes pg_dump 19 from EDB's zip over HTTPS", () => {
    expect(spec.url).toMatch(/^https:\/\/get\.enterprisedb\.com\/postgresql\/postgresql-19\.\d+-\d+-windows-x64-binaries\.zip$/)
    expect(spec.bin).toContain('pgsql/bin/pg_dump.exe')
    expect(readme).toContain(spec.url)
  })

  it('has every licence it lists', () => {
    expect(spec.licenses.filter((name) => !existsSync(path.join(root, 'build', 'pg-licenses', name)))).toEqual([])
  })

  it("names each LGPL library's version and source link in the README", () => {
    for (const lib of spec.lgpl) {
      expect(spec.bin).toContain(`pgsql/bin/${lib.file}`)
      expect(readme).toContain(lib.source)
      expect(readme).toContain(`${lib.version}: ${lib.source}`)
    }
  })

  it('lists every bundled file in the README', () => {
    for (const file of spec.bin) expect(readme).toContain(path.posix.basename(file))
  })
})
