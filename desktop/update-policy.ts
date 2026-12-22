import { readFile } from 'fs/promises'
import { writeFileSync } from 'fs'

// What the updater keeps in <data>/updates.json.
export interface UpdateState {
  checkAtStartup: boolean // Help → Check for Updates at Startup
  remindAfter: string | null // ISO time; startup checks before it are skipped (Remind me later)
}

export const DEFAULT_UPDATE_STATE: UpdateState = { checkAtStartup: true, remindAfter: null }
const REMIND_LATER_MS = 7 * 24 * 60 * 60 * 1000

// Only installs that electron-updater can replace: the Windows installer's, and the .deb
// (electron-builder writes resources/package-type for it). Folder builds and `electron .` can't.
export function canSelfUpdate(copy: { platform: string; packaged: boolean; packageType?: string }): boolean {
  if (!copy.packaged) return false
  if (copy.platform === 'win32') return true
  return copy.platform === 'linux' && copy.packageType?.trim() === 'deb'
}

export function shouldCheckAtStartup(state: UpdateState, now: Date): boolean {
  if (!state.checkAtStartup) return false
  return state.remindAfter === null || now.getTime() >= new Date(state.remindAfter).getTime()
}

export function remindLater(state: UpdateState, now: Date): UpdateState {
  return { ...state, remindAfter: new Date(now.getTime() + REMIND_LATER_MS).toISOString() }
}

export async function loadUpdateState(file: string): Promise<UpdateState> {
  let saved: unknown
  try {
    saved = JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return DEFAULT_UPDATE_STATE // missing or corrupt
  }
  if (typeof saved !== 'object' || saved === null || Array.isArray(saved)) return DEFAULT_UPDATE_STATE
  const { checkAtStartup, remindAfter } = saved as Record<string, unknown>
  return {
    checkAtStartup: typeof checkAtStartup === 'boolean' ? checkAtStartup : DEFAULT_UPDATE_STATE.checkAtStartup,
    remindAfter: typeof remindAfter === 'string' && !Number.isNaN(Date.parse(remindAfter)) ? remindAfter : null,
  }
}

export function saveUpdateState(file: string, state: UpdateState): void {
  writeFileSync(file, JSON.stringify(state), { mode: 0o600 })
}

export function updatePrompt(update: { current: string; next: string; sizeBytes?: number; platform: string }) {
  const size = update.sizeBytes ? ` (${Math.round(update.sizeBytes / (1024 * 1024))} MB)` : ''
  const password = update.platform === 'linux' ? ' Installing it asks for your password.' : ''
  return {
    title: 'Update available',
    message: `pgconsole ${update.next} is available`,
    detail: `You have ${update.current}. Install downloads it${size} and restarts pgconsole.${password}`,
    buttons: ['Install', 'Remind me later'],
  }
}

// A password request that fails this fast wasn't cancelled by a person: the desktop couldn't
// show the prompt. GNOME on Xorg dismisses it when another program holds the keyboard and
// mouse at that moment, an open menu say.
const PROMPT_NOT_SHOWN_MS = 1_000

// What the "wasn't updated" message says, and its buttons. On Linux, Try Again asks for the
// password once more with the package already downloaded.
export function installFailure(failure: { platform: string; elapsedMs: number; error: string }) {
  if (failure.platform !== 'linux') return { reason: `Installing failed: ${failure.error}`, buttons: ['OK'] }
  return {
    reason:
      failure.elapsedMs < PROMPT_NOT_SHOWN_MS
        ? "The password prompt couldn't be shown. Close any open menus, then click Try Again."
        : 'The password prompt was cancelled, or installing failed.',
    buttons: ['Try Again', 'Later'],
  }
}
