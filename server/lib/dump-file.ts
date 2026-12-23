// Dumps a database, a schema or a table as plain SQL with pg_dump, into the file the desktop
// app's Save dialog chose (SPEC-sql-files.md). pg_dump writes <file>.part, which is renamed
// over the file when it succeeds and deleted on an error or Cancel. The connection reaches
// pg_dump in its environment, never in its arguments.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { createClient, type ConnectionDetails } from './db'
import { findPgDump, serverMajor, type FindPgDumpOptions } from './pg-tools'

export type DumpScope =
  | { kind: 'database' }
  | { kind: 'schema'; schema: string }
  | { kind: 'table'; schema: string; table: string }

export const DUMP_CONTENTS = ['structure_and_data', 'structure', 'data'] as const
export type DumpContent = (typeof DUMP_CONTENTS)[number]

export interface DumpOptions {
  details: ConnectionDetails
  appUser: string
  filePath: string
  scope: DumpScope
  content: DumpContent
  ownersAndPrivileges: boolean
  clean: boolean
  inserts: boolean
  signal: AbortSignal
  // What pg_dump is working on: "public.orders".
  onProgress: (current: string) => void
  // Where to look for pg_dump; the server's version is asked here.
  pgDump: Omit<FindPgDumpOptions, 'serverMajor'>
}

export class DumpCancelledError extends Error {
  constructor() {
    super('The dump was cancelled')
    this.name = 'DumpCancelledError'
  }
}

const MESSAGE_LINES = 20

// In double quotes, pg_dump takes a name literally: *, ? and . aren't patterns there.
const quoteName = (name: string) => `"${name.replaceAll('"', '""')}"`

export function pgDumpArgs(options: Pick<DumpOptions, 'scope' | 'content' | 'ownersAndPrivileges' | 'clean' | 'inserts'>, file: string): string[] {
  const { scope } = options
  const args = ['--format=plain', '--encoding=UTF8', '--verbose', `--file=${file}`]
  if (options.content === 'structure') args.push('--schema-only')
  if (options.content === 'data') args.push('--data-only')
  if (!options.ownersAndPrivileges) args.push('--no-owner', '--no-privileges')
  if (options.clean) args.push('--clean', '--if-exists')
  if (options.inserts) args.push('--inserts', '--rows-per-insert=1000')
  if (scope.kind === 'schema') args.push(`--schema=${quoteName(scope.schema)}`)
  if (scope.kind === 'table') args.push(`--table=${quoteName(scope.schema)}.${quoteName(scope.table)}`)
  return args
}

// The backend's environment without any PG* variable (a PGSERVICE or PGPASSFILE of the
// user's must not change the connection), then the connection's.
export function pgDumpEnv(details: ConnectionDetails, inherited: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(inherited)) {
    const name = key.toUpperCase()
    if (!name.startsWith('PG') && name !== 'LC_ALL') env[key] = value
  }
  Object.assign(env, {
    PGHOST: details.host,
    PGPORT: String(details.port),
    PGUSER: details.username,
    PGDATABASE: details.database,
    PGSSLMODE: details.sslMode,
    PGCONNECT_TIMEOUT: '10',
    // English messages: the progress is read from them.
    LC_MESSAGES: 'C',
  })
  if (details.password !== undefined) env.PGPASSWORD = details.password
  // libpq checks the server's certificate against the system's CAs, as the app's own
  // connections do (libpq 16 and newer).
  if (details.sslMode === 'verify-full') env.PGSSLROOTCERT = 'system'
  return env
}

// --verbose names each object: `pg_dump: creating TABLE "public.orders"`, then
// `pg_dump: dumping contents of table "public.orders"`.
function dumping(line: string): string | undefined {
  const prefix = 'pg_dump: '
  if (!line.startsWith(prefix)) return undefined
  const text = line.slice(prefix.length)
  if (!text.startsWith('creating ') && !text.startsWith('dumping contents of table ')) return undefined
  const start = text.indexOf('"')
  return start >= 0 && text.length > start + 1 && text.endsWith('"') ? text.slice(start + 1, -1) : undefined
}

// pg_dump's errors, warnings, details and hints, and libpq's lines; not its progress.
function isMessage(line: string): boolean {
  if (!line.startsWith('pg_dump: ')) return line.trim() !== ''
  return ['error:', 'warning:', 'detail:', 'hint:'].some((level) => line.startsWith(`pg_dump: ${level}`))
}

export async function dumpToFile(options: DumpOptions): Promise<{ size: number }> {
  const { details, filePath, signal, onProgress } = options
  const partPath = `${filePath}.part`
  if (signal.aborted) throw new DumpCancelledError()

  const client = createClient(details, options.appUser)
  let major: number
  try {
    major = await serverMajor(client)
  } finally {
    await client.end({ timeout: 0 })
  }
  const pgDump = await findPgDump({ ...options.pgDump, serverMajor: major })
  if (signal.aborted) throw new DumpCancelledError()

  const child = spawn(pgDump.path, pgDumpArgs(options, partPath), {
    env: pgDumpEnv(details),
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  })
  const messages: string[] = []
  createInterface({ input: child.stderr }).on('line', (line) => {
    const current = dumping(line)
    if (current) onProgress(current)
    else if (isMessage(line)) {
      messages.push(line)
      if (messages.length > MESSAGE_LINES) messages.shift()
    }
  })
  const kill = () => child.kill()
  signal.addEventListener('abort', kill, { once: true })

  try {
    const [code, killedBy] = (await once(child, 'close')) as [number | null, NodeJS.Signals | null]
    if (signal.aborted) throw new DumpCancelledError()
    if (code !== 0) throw new Error(messages.length > 0 ? messages.join('\n') : `pg_dump stopped (${code ?? killedBy})`)
    try {
      await rename(partPath, filePath)
    } catch (err) {
      throw new Error(`Couldn't write ${path.basename(filePath)} (${err instanceof Error ? err.message : err}). If another program has it open, close it and dump again.`)
    }
    return { size: (await stat(filePath)).size }
  } catch (err) {
    await rm(partPath, { force: true })
    throw signal.aborted ? new DumpCancelledError() : err
  } finally {
    signal.removeEventListener('abort', kill)
  }
}
