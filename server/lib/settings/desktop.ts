// Handshake with the pgconsole desktop app, which runs this server in an Electron utility
// process. The app sends the settings key and the per-launch token over the process's
// message port (never argv or the environment); the server answers with its port.
// Later, the app sends each file chosen in its Save dialog for an export, the same way.
// On Windows, the init message also names the pg_dump the app ships (SPEC-sql-files.md).
import path from 'path'
import type { ExportFileRegistry } from '../export-file'

// Electron's process.parentPort, typed here so the server never imports Electron.
export interface ParentPort {
  once(event: 'message', listener: (event: { data: unknown }) => void): unknown
  on(event: 'message', listener: (event: { data: unknown }) => void): unknown
  postMessage(message: unknown): void
}

export interface DesktopInit {
  dataKey: Buffer
  token: string
  pgDump?: string // the app's own pg_dump, an absolute path
}

const KEY_BYTES = 32
const MIN_TOKEN_LENGTH = 32
const INIT_TIMEOUT_MS = 10_000

export function waitForInit(port: ParentPort, timeoutMs = INIT_TIMEOUT_MS): Promise<DesktopInit> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`No init message from the desktop app within ${timeoutMs / 1000} s`)), timeoutMs)
    port.once('message', ({ data }) => {
      clearTimeout(timer)
      const init = parseInit(data)
      // The message holds secrets, so the error never repeats it.
      if (init) resolve(init)
      else reject(new Error('The desktop app sent an invalid init message'))
    })
  })
}

function parseInit(data: unknown): DesktopInit | undefined {
  if (typeof data !== 'object' || data === null) return undefined
  const { type, dataKey, token, pgDump } = data as Record<string, unknown>
  if (type !== 'init' || typeof dataKey !== 'string' || typeof token !== 'string') return undefined
  if (token.length < MIN_TOKEN_LENGTH) return undefined
  if (pgDump !== undefined && (typeof pgDump !== 'string' || !path.isAbsolute(pgDump))) return undefined
  const key = Buffer.from(dataKey, 'base64')
  // Buffer.from skips characters that aren't base64; a round trip catches them.
  if (key.length !== KEY_BYTES || key.toString('base64') !== dataKey) return undefined
  return pgDump === undefined ? { dataKey: key, token } : { dataKey: key, token, pgDump }
}

export function postReady(port: ParentPort, listeningPort: number): void {
  port.postMessage({ type: 'ready', port: listeningPort })
}

// A file the user chose in the app's Save dialog (export-file) or Open dialog (import-file,
// and sql-file for Run SQL File), named by a token.
export type ChosenFileMessage = 'export-file' | 'import-file' | 'sql-file'

export function parseChosenFile(data: unknown, expected: ChosenFileMessage): { token: string; path: string } | undefined {
  if (typeof data !== 'object' || data === null) return undefined
  const { type, token, path: filePath } = data as Record<string, unknown>
  if (type !== expected || typeof token !== 'string' || typeof filePath !== 'string') return undefined
  if (token.length < MIN_TOKEN_LENGTH || !path.isAbsolute(filePath)) return undefined
  return { token, path: filePath }
}

// Adds each chosen file to the registry and says so, so the app hands the page its token
// only once an export or import with it can start.
export function acceptChosenFiles(port: ParentPort, type: ChosenFileMessage, registry: ExportFileRegistry): void {
  port.on('message', ({ data }) => {
    const file = parseChosenFile(data, type)
    if (!file) return
    registry.add(file.token, file.path)
    port.postMessage({ type: `${type}-added`, token: file.token })
  })
}
