// Finds the pg_dump that dumps a server (SPEC-sql-files.md). The candidates, in order: the
// path set in Settings, the desktop app's own (Windows), then the installed ones. pg_dump
// dumps servers back to 9.2 and refuses newer ones, so the newest whose major version is at
// least the server's is used; a suitable Settings path wins over a newer one.
import { execFile } from 'node:child_process'
import { readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import type postgres from 'postgres'

const run = promisify(execFile)

const VERSION_TIMEOUT_MS = 5000

export interface PgDump {
  path: string
  version: string // as pg_dump --version says it: "19.0"
  major: number // 19; 9.6 for 9.6
}

export interface FindPgDumpOptions {
  serverMajor: number
  settingsPath?: string
  bundledPath?: string
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  // Folders whose <version>/bin holds an installed pg_dump: /usr/lib/postgresql on Linux,
  // %ProgramFiles%\PostgreSQL on Windows.
  roots?: string[]
}

export class PgDumpNotFoundError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PgDumpNotFoundError'
  }
}

// The desktop app's own pg_dump (Windows: resources\pg\bin\pg_dump.exe), as its main
// process tells the backend; unset in the browser version and on Linux.
let bundledPgDump: string | undefined

export function setBundledPgDump(file: string | undefined): void {
  bundledPgDump = file
}

export function getBundledPgDump(): string | undefined {
  return bundledPgDump
}

// server_version_num: 190002 is 19, 90624 is 9.6.
export function majorFromVersionNum(num: number): number {
  return num >= 100000 ? Math.floor(num / 10000) : Math.floor(num / 10000) + (Math.floor(num / 100) % 100) / 10
}

export async function serverMajor(sql: postgres.Sql): Promise<number> {
  const [row] = await sql`SELECT current_setting('server_version_num')::int AS num`
  return majorFromVersionNum(row.num as number)
}

// --version runs once per file, and again when the file changes.
const versions = new Map<string, { mtimeMs: number; version: PgDump | undefined }>()

export async function pgDumpVersion(file: string): Promise<PgDump | undefined> {
  let mtimeMs: number
  try {
    mtimeMs = (await stat(file)).mtimeMs
  } catch {
    return undefined
  }
  const cached = versions.get(file)
  if (cached && cached.mtimeMs === mtimeMs) return cached.version
  let version: PgDump | undefined
  try {
    const { stdout } = await run(file, ['--version'], { timeout: VERSION_TIMEOUT_MS, windowsHide: true })
    const match = /^pg_dump \(PostgreSQL\) ((\d+)(?:\.(\d+))?\S*)/.exec(stdout.trim())
    if (match) {
      const first = Number(match[2])
      version = { path: file, version: match[1], major: first >= 10 ? first : first + Number(match[3] ?? 0) / 10 }
    }
  } catch {
    version = undefined
  }
  versions.set(file, { mtimeMs, version })
  return version
}

async function installed(roots: string[], exe: string): Promise<string[]> {
  const found: string[] = []
  for (const root of roots) {
    const entries = await readdir(root).catch(() => [] as string[])
    for (const entry of entries) found.push(path.join(root, entry, 'bin', exe))
  }
  return found
}

function onPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, exe: string): string[] {
  // Windows names it Path; a copy of the environment keeps that spelling.
  const key = Object.keys(env).find((name) => (platform === 'win32' ? name.toUpperCase() === 'PATH' : name === 'PATH'))
  const dirs = (key ? env[key] ?? '' : '').split(platform === 'win32' ? ';' : ':').filter(Boolean)
  return dirs.map((dir) => path.join(dir, exe))
}

export async function findPgDump(options: FindPgDumpOptions): Promise<PgDump> {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const exe = platform === 'win32' ? 'pg_dump.exe' : 'pg_dump'
  const roots = options.roots ?? (platform === 'win32'
    ? [path.join(env.ProgramFiles ?? 'C:\\Program Files', 'PostgreSQL')]
    : ['/usr/lib/postgresql'])

  const candidates: { file: string; fromPath: boolean }[] = [
    ...[options.settingsPath, options.bundledPath].filter((file): file is string => !!file).map((file) => ({ file, fromPath: false })),
    ...(await installed(roots, exe)).map((file) => ({ file, fromPath: false })),
    ...onPath(env, platform, exe).map((file) => ({ file, fromPath: true })),
  ]

  // The same file reached twice is asked once. On Debian and Ubuntu, /usr/bin/pg_dump is
  // pg_wrapper, which picks a version itself; the real ones are under /usr/lib/postgresql.
  const seen = new Set<string>()
  const files: string[] = []
  for (const { file, fromPath } of candidates) {
    const real = await realpath(file).catch(() => undefined)
    if (real && (seen.has(real) || (fromPath && path.basename(real) === 'pg_wrapper'))) continue
    if (real) seen.add(real)
    if (real || file === options.settingsPath) files.push(file)
  }

  const found = await Promise.all(files.map((file) => pgDumpVersion(file)))
  const fits = (pgDump: PgDump | undefined): pgDump is PgDump => !!pgDump && pgDump.major >= options.serverMajor
  const settings = options.settingsPath ? found[files.indexOf(options.settingsPath)] : undefined
  if (settings && settings.major >= options.serverMajor) return settings
  const best = found.filter(fits).reduce<PgDump | undefined>((newest, pgDump) => (!newest || pgDump.major > newest.major ? pgDump : newest), undefined)
  if (best) return best

  const needed = options.serverMajor
  let message = `Dumping PostgreSQL ${needed} needs pg_dump ${needed} or newer.`
  if (options.settingsPath) {
    message += settings
      ? ` The pg_dump in Settings, ${options.settingsPath}, is version ${settings.version}.`
      : ` The pg_dump in Settings, ${options.settingsPath}, doesn't run.`
  }
  message += platform === 'linux'
    ? ` On Ubuntu or Debian: sudo apt install postgresql-common && sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh && sudo apt install postgresql-client-${needed}. Or choose a pg_dump in Settings.`
    : ' Choose a pg_dump in Settings.'
  throw new PgDumpNotFoundError(message)
}
