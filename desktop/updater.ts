import { app, dialog, shell, type BrowserWindow, type MessageBoxOptions } from 'electron'
import { autoUpdater, type UpdateInfo } from 'electron-updater'
import { readFileSync } from 'fs'
import path from 'path'
import { openLog } from './backend'
import {
  canSelfUpdate,
  installFailure,
  loadUpdateState,
  remindLater,
  saveUpdateState,
  shouldCheckAtStartup,
  updatePrompt,
  type UpdateState,
} from './update-policy'

const RELEASES_URL = 'https://github.com/Dhruv-2911/pgconsole/releases'
// After the page has loaded, so the check never slows startup down.
const STARTUP_DELAY_MS = 3_000

export interface Updater {
  readonly canUpdate: boolean
  readonly checkAtStartup: boolean
  setCheckAtStartup(on: boolean): void
  startupCheck(): void // once, after the page has loaded
  checkNow(): void // Help → Check for Updates…
}

interface UpdaterOptions {
  dataDir: string
  logsDir: string
  window: () => BrowserWindow | undefined
}

// Updates from the fork's published GitHub Releases (resources/app-update.yml). Nothing is
// downloaded or installed until the user clicks Install in the prompt.
export async function createUpdater({ dataDir, logsDir, window }: UpdaterOptions): Promise<Updater> {
  const stateFile = path.join(dataDir, 'updates.json')
  let state = await loadUpdateState(stateFile)
  const save = (next: UpdateState) => {
    state = next
    saveUpdateState(stateFile, next)
  }
  const box = (options: MessageBoxOptions) => {
    const parent = window()
    return parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options)
  }
  const canUpdate = canSelfUpdate({ platform: process.platform, packaged: app.isPackaged, packageType: readPackageType() })

  if (!canUpdate) {
    return {
      canUpdate,
      get checkAtStartup() {
        return state.checkAtStartup
      },
      setCheckAtStartup: (on) => save({ ...state, checkAtStartup: on }),
      startupCheck: () => {},
      checkNow: () => {
        void box({
          type: 'info',
          title: 'Check for Updates',
          message: "This copy of pgconsole can't update itself",
          detail: `Download new versions from ${RELEASES_URL}`,
          buttons: ['Open Releases Page', 'OK'],
          defaultId: 0,
          cancelId: 1,
          noLink: true,
        }).then(({ response }) => {
          if (response === 0) void shell.openExternal(RELEASES_URL)
        })
      },
    }
  }

  const log = await openLog(path.join(logsDir, 'updater.log'))
  const note = (text: string) => log.write(`${new Date().toISOString()} ${text}\n`)
  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = false
  // electron-updater's own warnings and errors; the notes below record each step.
  autoUpdater.logger = {
    info: () => {},
    debug: () => {},
    warn: (message?: unknown) => String(message ?? '').trim() && note(`warning: ${String(message)}`),
    error: (message?: unknown) => String(message ?? '').trim() && note(`error: ${String(message)}`),
  }
  // Also keeps an 'error' event from ending the main process, which it would without a listener.
  autoUpdater.on('error', (err) => note(`error: ${firstLine(err)}`))
  autoUpdater.on('download-progress', (progress) => window()?.setProgressBar(progress.percent / 100))
  if (process.platform === 'linux') {
    // One `apt install <file>` behind one password prompt. The default, `dpkg -i`, runs
    // `apt-get install -f` behind a second prompt after any failure, a cancelled prompt too.
    process.env.ELECTRON_BUILDER_LINUX_PACKAGE_MANAGER = 'apt'
  }

  let busy = false

  async function check(manual: boolean): Promise<void> {
    if (busy) return
    busy = true
    try {
      const current = app.getVersion()
      note(`checking for updates (${manual ? 'Help menu' : 'startup'}); this is ${current}`)
      let info: UpdateInfo | undefined
      try {
        const result = await autoUpdater.checkForUpdates()
        info = result?.isUpdateAvailable ? result.updateInfo : undefined
      } catch (err) {
        note('the check failed')
        if (manual) {
          await box({ type: 'error', title: 'Check for Updates', message: "pgconsole couldn't check for updates", detail: firstLine(err), buttons: ['OK'] })
        }
        return
      }
      if (!info) {
        note('no newer version')
        if (manual) await box({ type: 'info', title: 'Check for Updates', message: `pgconsole ${current} is the latest version`, buttons: ['OK'] })
        return
      }
      note(`${info.version} is available`)
      const prompt = updatePrompt({ current, next: info.version, sizeBytes: packageSize(info), platform: process.platform })
      const { response } = await box({ type: 'info', ...prompt, defaultId: 0, cancelId: 1, noLink: true })
      if (response !== 0) {
        save(remindLater(state, new Date()))
        note(`remind me later: no startup check before ${state.remindAfter}`)
        return
      }
      save({ ...state, remindAfter: null })
      await install(info)
    } finally {
      busy = false
    }
  }

  async function install(info: UpdateInfo): Promise<void> {
    note(`downloading ${info.version}`)
    try {
      await autoUpdater.downloadUpdate()
    } catch (err) {
      note('the download failed')
      await notUpdated(`The download failed: ${firstLine(err)}`)
      return
    } finally {
      window()?.setProgressBar(-1)
    }
    // A failed install (a cancelled password prompt, say) comes as an 'error' event while
    // quitAndInstall runs, and pgconsole keeps running. Otherwise it quits and restarts.
    for (;;) {
      note(`installing ${info.version}`)
      let failure: unknown
      const onError = (err: Error) => {
        failure = err
      }
      const started = Date.now()
      autoUpdater.on('error', onError)
      try {
        autoUpdater.quitAndInstall(true, true)
      } finally {
        autoUpdater.off('error', onError)
      }
      if (!failure) return
      const elapsedMs = Date.now() - started
      note(`the install failed after ${elapsedMs} ms`)
      const { reason, buttons } = installFailure({ platform: process.platform, elapsedMs, error: firstLine(failure) })
      const { response } = await notUpdated(reason, buttons)
      if (buttons[response] !== 'Try Again') return
    }
  }

  const notUpdated = (reason: string, buttons = ['OK']) =>
    box({
      type: 'error',
      title: 'pgconsole',
      message: "pgconsole wasn't updated",
      detail: `${reason} It is offered again the next time pgconsole starts. Details are in ${path.join(logsDir, 'updater.log')}.`,
      buttons,
      defaultId: 0,
      cancelId: buttons.length - 1,
      noLink: true,
    })

  return {
    canUpdate,
    get checkAtStartup() {
      return state.checkAtStartup
    },
    setCheckAtStartup: (on) => save({ ...state, checkAtStartup: on }),
    startupCheck: () => {
      if (!shouldCheckAtStartup(state, new Date())) {
        note(state.checkAtStartup ? `no startup check before ${state.remindAfter}` : 'the startup check is off')
        return
      }
      setTimeout(() => void check(false), STARTUP_DELAY_MS)
    },
    checkNow: () => void check(true),
  }
}

// electron-builder writes it into the .deb's resources; electron-updater reads it the same way.
function readPackageType(): string | undefined {
  try {
    return readFileSync(path.join(process.resourcesPath, 'package-type'), 'utf8')
  } catch {
    return undefined
  }
}

function packageSize(info: UpdateInfo): number | undefined {
  return info.files.find((file) => file.url.endsWith(process.platform === 'win32' ? '.exe' : '.deb'))?.size
}

function firstLine(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).split('\n')[0].slice(0, 300)
}
