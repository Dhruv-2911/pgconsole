import os from 'os'
import path from 'path'
import { mkdir } from 'fs/promises'

// Folder name under the OS app-data directory. Renaming the product means changing this.
export const APP_DIR_NAME = 'pgconsole'

// Default settings directory per platform. Arguments are injectable for tests.
export function defaultDataDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homedir: string = os.homedir()
): string {
  if (platform === 'win32') {
    return path.win32.join(env.APPDATA || path.win32.join(homedir, 'AppData', 'Roaming'), APP_DIR_NAME)
  }
  if (platform === 'darwin') {
    return path.posix.join(homedir, 'Library', 'Application Support', APP_DIR_NAME)
  }
  // XDG Base Directory spec: a relative XDG_CONFIG_HOME is invalid and must be ignored
  const xdg = env.XDG_CONFIG_HOME && path.posix.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : undefined
  return path.posix.join(xdg || path.posix.join(homedir, '.config'), APP_DIR_NAME)
}

// Create the directory (and parents) readable only by the current user. Mode is ignored on Windows.
export async function ensureDataDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
}
