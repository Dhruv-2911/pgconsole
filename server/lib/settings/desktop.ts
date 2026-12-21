// Handshake with the pgconsole desktop app, which runs this server in an Electron utility
// process. The app sends the settings key and the per-launch token over the process's
// message port (never argv or the environment); the server answers with its port.

// Electron's process.parentPort, typed here so the server never imports Electron.
export interface ParentPort {
  once(event: 'message', listener: (event: { data: unknown }) => void): unknown
  postMessage(message: unknown): void
}

export interface DesktopInit {
  dataKey: Buffer
  token: string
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
  const { type, dataKey, token } = data as Record<string, unknown>
  if (type !== 'init' || typeof dataKey !== 'string' || typeof token !== 'string') return undefined
  if (token.length < MIN_TOKEN_LENGTH) return undefined
  const key = Buffer.from(dataKey, 'base64')
  // Buffer.from skips characters that aren't base64; a round trip catches them.
  if (key.length !== KEY_BYTES || key.toString('base64') !== dataKey) return undefined
  return { dataKey: key, token }
}

export function postReady(port: ParentPort, listeningPort: number): void {
  port.postMessage({ type: 'ready', port: listeningPort })
}
