// Usage: node scripts/fetch-pg-windows.mjs
// The release workflow runs this before building the Windows installer (SPEC-sql-files.md):
// it downloads EDB's PostgreSQL binaries zip named in scripts/pg-windows.json into
// build/pg-cache/ (a cached zip with the pinned SHA-256 is used as it is), refuses a zip
// with another SHA-256, and extracts pg_dump.exe and the DLLs listed there into
// build/pg-win/bin, with the licences from build/pg-licenses/ in build/pg-win/licenses.
// The installer ships build/pg-win as resources\pg (electron-builder.config.cjs).
import { createHash } from 'node:crypto'
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { unzipSync } from 'fflate'

const repo = fileURLToPath(new URL('..', import.meta.url))
const sha256 = (data) => createHash('sha256').update(data).digest('hex')

export async function fetchPgWindows({
  config = path.join(repo, 'scripts', 'pg-windows.json'),
  cacheDir = path.join(repo, 'build', 'pg-cache'),
  outDir = path.join(repo, 'build', 'pg-win'),
  licensesDir = path.join(repo, 'build', 'pg-licenses'),
  log = console.log,
} = {}) {
  const spec = JSON.parse(await readFile(config, 'utf8'))
  const zipName = path.posix.basename(new URL(spec.url).pathname)
  const cached = path.join(cacheDir, zipName)

  let zip = await readFile(cached).catch(() => undefined)
  if (zip && sha256(zip) === spec.sha256) {
    log(`Using the cached ${zipName}`)
  } else {
    log(`Downloading ${spec.url}`)
    const response = await fetch(spec.url)
    if (!response.ok) throw new Error(`Downloading ${spec.url}: HTTP ${response.status}`)
    zip = new Uint8Array(await response.arrayBuffer())
    const actual = sha256(zip)
    log(`SHA-256 ${actual}`)
    if (spec.sha256 === 'PIN_ME') {
      throw new Error(`scripts/pg-windows.json doesn't pin the zip's SHA-256 yet. This download's is ${actual}. Nothing was extracted.`)
    }
    if (actual !== spec.sha256) throw new Error(`${spec.url} has SHA-256 ${actual}, not the pinned ${spec.sha256}. Nothing was extracted.`)
    await mkdir(cacheDir, { recursive: true })
    await writeFile(`${cached}.part`, zip)
    await rename(`${cached}.part`, cached)
  }

  // Only the listed files are inflated; the names of the rest of their folder are logged,
  // to choose from when pg_dump needs another DLL.
  const wanted = new Set(spec.bin)
  const folders = new Set(spec.bin.map((name) => path.posix.dirname(name)))
  const others = new Map([...folders].map((folder) => [folder, []]))
  const files = unzipSync(zip, {
    filter: (file) => {
      others.get(path.posix.dirname(file.name))?.push(path.posix.basename(file.name))
      return wanted.has(file.name)
    },
  })
  for (const [folder, names] of others) log(`In ${folder}: ${names.sort().join(', ')}`)
  const missing = spec.bin.filter((name) => !files[name])
  if (missing.length > 0) throw new Error(`Not in the zip: ${missing.join(', ')}`)

  await rm(outDir, { recursive: true, force: true })
  await mkdir(path.join(outDir, 'bin'), { recursive: true })
  await mkdir(path.join(outDir, 'licenses'))
  for (const name of spec.bin) await writeFile(path.join(outDir, 'bin', path.posix.basename(name)), files[name])
  for (const name of spec.licenses) await copyFile(path.join(licensesDir, name), path.join(outDir, 'licenses', name))
  log(`PostgreSQL ${spec.postgresql}: ${spec.bin.length} files in ${path.join(outDir, 'bin')}, ${spec.licenses.length} in ${path.join(outDir, 'licenses')}`)
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  fetchPgWindows().catch((err) => {
    console.error(err instanceof Error ? err.message : err)
    process.exit(1)
  })
}
