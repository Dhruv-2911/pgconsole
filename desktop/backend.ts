import { utilityProcess, type UtilityProcess } from 'electron'
import { createWriteStream } from 'fs'
import { mkdir, rename } from 'fs/promises'
import path from 'path'

export interface Backend {
  child: UtilityProcess
  origin: string // http://127.0.0.1:<port>
  token: string
}

interface StartOptions {
  serverPath: string // dist/server.mjs
  dataDir: string
  dataKey: Buffer
  token: string
  logFile: string
  notes: string[] // written at the top of the log
  pgDump?: string // the app's own pg_dump (Windows), for dumps
}

const READY_TIMEOUT_MS = 20_000

// Runs dist/server.mjs in an Electron utility process. The key and token go over the
// process's message port, never argv or the environment; the backend answers with its port.
export async function startBackend({ serverPath, dataDir, dataKey, token, logFile, notes, pgDump }: StartOptions): Promise<Backend> {
  const log = await openLog(logFile)
  for (const note of notes) log.write(`[desktop] ${note}\n`)
  const child = utilityProcess.fork(serverPath, ['--desktop', '--data-dir', dataDir], {
    stdio: 'pipe',
    serviceName: 'pgconsole backend',
  })
  child.stdout?.pipe(log, { end: false })
  child.stderr?.pipe(log, { end: false })
  child.once('exit', () => log.end())
  child.postMessage({ type: 'init', dataKey: dataKey.toString('base64'), token, ...(pgDump ? { pgDump } : {}) })

  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`The backend didn't start within ${READY_TIMEOUT_MS / 1000} s.\n\nDetails are in ${logFile}`))
    }, READY_TIMEOUT_MS)
    child.on('message', (message: { type?: string; port?: number }) => {
      if (message?.type === 'ready' && typeof message.port === 'number') {
        clearTimeout(timer)
        resolve(message.port)
      }
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`The backend exited during startup (code ${code}).\n\nDetails are in ${logFile}`))
    })
  })
  return { child, origin: `http://127.0.0.1:${port}`, token }
}

// One log per run; the previous run's is kept as <name>.old.log (backend.log, updater.log).
export async function openLog(logFile: string) {
  await mkdir(path.dirname(logFile), { recursive: true, mode: 0o700 })
  await rename(logFile, logFile.replace(/\.log$/, '.old.log')).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err
  })
  return createWriteStream(logFile, { mode: 0o600 })
}
