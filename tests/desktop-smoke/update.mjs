#!/usr/bin/env node
// Update test of a packaged pgconsole desktop app (release-autoupdate). A local web server
// offers the next version; the app's own resources/app-update.yml is pointed at it (and put
// back afterwards); the update prompt is answered as a user would, and each step is checked.
//
//   node tests/desktop-smoke/update.mjs --exe <app> --next <folder> --out <dir> [--install]
//
// <folder> holds the next version's package and latest.yml / latest-linux.yml
// (tests/desktop-smoke/next-version.config.cjs builds them). Without --install (Linux
// only), stand-ins for pkexec and sudo fail like a cancelled password prompt: nothing is
// installed and no password prompt reaches this screen. With --install (CI), the update is
// installed for real and the app must come back as the next version with its servers.
import { _electron as electron } from 'playwright-core'
import { execFileSync } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'

const { values: args } = parseArgs({
  options: {
    exe: { type: 'string' },
    next: { type: 'string' },
    out: { type: 'string' },
    install: { type: 'boolean', default: false },
  },
})
if (!args.exe || !args.next || !args.out) {
  console.error('Usage: node tests/desktop-smoke/update.mjs --exe <app> --next <folder> --out <dir> [--install]')
  process.exit(2)
}
const isWindows = process.platform === 'win32'
if (isWindows && !args.install) {
  console.error('On Windows there is no password step to stand in for: run with --install')
  process.exit(2)
}

const DAY = 24 * 60 * 60 * 1000
const launchArgs = isWindows ? [] : ['--password-store=basic']
const feedFile = path.join(path.dirname(args.exe), 'resources', 'app-update.yml')
const channelFile = isWindows ? 'latest.yml' : 'latest-linux.yml'
const packageExt = isWindows ? '.exe' : '.deb'
const nextVersion = /^version: (.+)$/m.exec(await readFile(path.join(args.next, channelFile), 'utf8'))[1].trim()

await mkdir(args.out, { recursive: true })
const work = await mkdtemp(path.join(os.tmpdir(), 'pgc-update-'))
const dataDir = path.join(work, 'data')
const standIns = path.join(work, 'stand-ins')
const env = {
  ...process.env,
  PGCONSOLE_DESKTOP_DATA_DIR: dataDir,
  // electron-updater downloads into the cache folder: keep this run's download out of ~/.cache
  ...(isWindows ? {} : { XDG_CACHE_HOME: path.join(work, 'cache') }),
  ...(args.install ? {} : { PATH: `${standIns}${path.delimiter}${process.env.PATH}` }),
}
if (!args.install) {
  await mkdir(standIns)
  // Every command electron-updater may use to ask for the password: each logs its call and
  // exits as pkexec does when its prompt is cancelled.
  for (const name of ['pkexec', 'sudo', 'gksudo', 'kdesudo', 'beesu']) {
    await writeFile(path.join(standIns, name), `#!/bin/sh\necho "${name} $*" >> "${standIns}/calls.log"\nexit 126\n`)
    await chmod(path.join(standIns, name), 0o755)
  }
}
setTimeout(() => finish('the whole run took over 8 minutes'), 8 * 60_000).unref()

// ---- Checks

const results = []
async function check(name, fn) {
  try {
    const detail = await fn()
    results.push({ name, ok: true })
    console.log(`PASS ${name}${detail ? ` (${detail})` : ''}`)
  } catch (err) {
    results.push({ name, ok: false })
    console.log(`FAIL ${name}: ${String(err?.message ?? err).split('\n')[0]}`)
  }
}
function expect(condition, message) {
  if (!condition) throw new Error(message)
}

// ---- Helpers

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (what, test, timeoutMs = 15_000) => {
  for (const start = Date.now(); Date.now() - start < timeoutMs; await sleep(250)) {
    if (await test()) return
  }
  throw new Error(`timed out waiting for ${what}`)
}

// The next version's files, as GitHub Releases would serve them. No .blockmap: the
// updater then downloads the whole package, as a first update does.
const requests = []
const feed = createServer(async (req, res) => {
  const name = decodeURIComponent(new URL(req.url, 'http://feed').pathname.slice(1))
  requests.push(name)
  const file = path.join(args.next, name)
  const info = name && !name.includes('/') && !name.includes('\\') && !name.endsWith('.blockmap') ? await stat(file).catch(() => undefined) : undefined
  if (!info?.isFile()) {
    res.writeHead(404).end()
    return
  }
  res.writeHead(200, { 'content-length': info.size })
  createReadStream(file).pipe(res)
})
await new Promise((resolve) => feed.listen(0, '127.0.0.1', resolve))
const packageRequested = () => requests.some((r) => r.endsWith(packageExt))

// The installed app's files may belong to root (/opt/pgconsole): then write with sudo -n,
// which fails instead of asking for a password.
async function writeAppFile(file, content) {
  try {
    await writeFile(file, content)
  } catch (err) {
    if (isWindows || !['EACCES', 'EPERM'].includes(err.code)) throw err
    execFileSync('sudo', ['-n', 'tee', file], { input: content, stdio: ['pipe', 'ignore', 'inherit'] })
  }
}
const originalFeed = await readFile(feedFile, 'utf8')
const cacheDirName = /^updaterCacheDirName: (.+)$/m.exec(originalFeed)?.[1]
const pointFeedAt = (url) => writeAppFile(feedFile, `provider: generic\nurl: ${url}\n${cacheDirName ? `updaterCacheDirName: ${cacheDirName}\n` : ''}`)
const feedUrl = `http://127.0.0.1:${feed.address().port}/`
await pointFeedAt(feedUrl)

// Launch with the message boxes replaced: each one is recorded and answered with the next
// label in `answers`. With no answer left it stays open, so nothing is clicked by mistake.
async function launch(answers) {
  const app = await electron.launch({ executablePath: args.exe, args: launchArgs, env, timeout: 60_000 })
  const page = await app.firstWindow()
  await app.evaluate(({ dialog }, answers) => {
    globalThis.smokeBoxes = []
    globalThis.smokeAnswers = answers
    dialog.showMessageBox = (...shown) => {
      const options = shown.at(-1)
      globalThis.smokeBoxes.push({ message: options.message, detail: options.detail, buttons: options.buttons ?? [] })
      const label = globalThis.smokeAnswers.shift()
      if (label === undefined) return new Promise(() => {})
      return Promise.resolve({ response: options.buttons.indexOf(label), checkboxChecked: false })
    }
  }, answers)
  page.setDefaultTimeout(15_000)
  await page.waitForLoadState('networkidle')
  return { app, page }
}
const boxes = (app) => app.evaluate(() => globalThis.smokeBoxes)
const clickMenu = (app, menuLabel, item) => app.evaluate(({ Menu, BrowserWindow }, [menuLabel, item]) => {
  const window = BrowserWindow.getAllWindows()[0]
  const menu = Menu.getApplicationMenu().items.find((m) => m.label.replace('&', '') === menuLabel)
  menu.submenu.items.find((i) => i.label === item).click(undefined, window, window.webContents)
}, [menuLabel, item])
const rpc = (page, method, body) => page.evaluate(([method, body]) => fetch(`/settings.v1.SettingsService/${method}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
}).then((r) => r.json()), [method, body])

// The app the updater started after installing, outside Playwright: its pids.
function updatedAppPids() {
  if (isWindows) {
    const list = execFileSync('tasklist', ['/FI', `IMAGENAME eq ${path.basename(args.exe)}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' })
    return [...list.matchAll(/^"[^"]+","(\d+)"/gm)].map((m) => Number(m[1]))
  }
  try {
    return execFileSync('pgrep', ['-f', `^${args.exe}`], { encoding: 'utf8' }).trim().split('\n').map(Number)
  } catch {
    return [] // pgrep exits 1 when nothing matches
  }
}

// Windows: the command line of the app's main process that Playwright didn't start (it adds
// --remote-debugging-port), i.e. the one the installer started. A new pid proves nothing there:
// the installer inherits the app's output pipes, so Playwright reports the old app closed only
// when the installer exits, after the restart.
function startedByInstaller() {
  return execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    `Get-CimInstance Win32_Process -Filter "Name='${path.basename(args.exe)}'" | ForEach-Object { $_.CommandLine }`,
  ], { encoding: 'utf8' }).split(/\r?\n/).find((line) => line.trim() && !line.includes('--type=') && !line.includes('--remote-debugging-port'))
}

// The installed version: the uninstall entry the installer writes when it is done, or dpkg's.
function installedVersion() {
  try {
    if (isWindows) {
      return execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        "(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' | Where-Object DisplayName -like 'pgconsole*').DisplayVersion",
      ], { encoding: 'utf8' }).trim()
    }
    return execFileSync('dpkg-query', ['-W', '-f=${Version}', 'pgconsole'], { encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}

// When the restarted app doesn't appear: the app's and the desktop shell's processes, with
// their sessions, next to this test's own.
function processReport() {
  if (!isWindows) return execFileSync('ps', ['-eo', 'pid,ppid,args'], { encoding: 'utf8' }).split('\n').filter((l) => /pgconsole/.test(l)).join('\n')
  return execFileSync('tasklist', ['/FO', 'CSV', '/NH'], { encoding: 'utf8' }).split(/\r?\n/)
    .filter((l) => /pgconsole|explorer|setup|installer/i.test(l) || l.includes(`"${process.pid}"`)).join('\n')
}

let app
let page
const currentVersion = JSON.parse(await readFile(path.join(import.meta.dirname, '../../package.json'), 'utf8')).version

const updatesFile = path.join(dataDir, 'updates.json')
const savedSetting = async () => JSON.parse(await readFile(updatesFile, 'utf8').catch(() => '{}')).checkAtStartup

await check('offline, startup shows nothing and the app works', async () => {
  await pointFeedAt('http://127.0.0.1:1/') // nothing listens on port 1
  ;({ app, page } = await launch([]))
  const log = path.join(dataDir, 'logs', 'updater.log')
  await until('the startup check to fail', async () => /the check failed/.test(await readFile(log, 'utf8').catch(() => '')), 30_000)
  expect((await boxes(app)).length === 0, `a box appeared: ${(await boxes(app))[0]?.message}`)
  const answer = await rpc(page, 'ListServers', {})
  expect(!answer.code, `the app answers ${JSON.stringify(answer)}`)
})

await check('with Check for Updates at Startup off, a relaunch makes no request', async () => {
  await clickMenu(app, 'Help', 'Check for Updates at Startup')
  await until('the setting to be saved off', async () => (await savedSetting()) === false)
  await app.close()
  await pointFeedAt(feedUrl)
  ;({ app, page } = await launch([]))
  await sleep(10_000)
  expect((await boxes(app)).length === 0, `a box appeared: ${(await boxes(app))[0]?.message}`)
  expect(requests.length === 0, `the app checked: ${requests.join(', ')}`)
  await clickMenu(app, 'Help', 'Check for Updates at Startup')
  await until('the setting to be saved on', async () => (await savedSetting()) === true)
  await app.close()
})

await check('a newer version is offered at startup, and nothing downloads before Install', async () => {
  ;({ app, page } = await launch(['Remind me later']))
  // Saved without a reachable database (port 1): only to see it kept after the update.
  await rpc(page, 'SaveServer', { server: { name: 'kept through the update', host: '127.0.0.1', port: 1, username: 'pgc' } })
  await until('the update prompt', async () => (await boxes(app)).length > 0, 30_000)
  const [box] = await boxes(app)
  expect(box.message === `pgconsole ${nextVersion} is available`, `the prompt says "${box.message}"`)
  expect(box.buttons.join() === 'Install,Remind me later', `buttons: ${box.buttons.join(', ')}`)
  await sleep(1000)
  expect(requests.length > 0 && requests.every((r) => r === channelFile), `requests: ${requests.join(', ')}`)
  const state = JSON.parse(await readFile(updatesFile, 'utf8'))
  expect(Date.parse(state.remindAfter) - Date.now() > 6.9 * DAY, `remindAfter is ${state.remindAfter}`)
  return box.detail
})

await check('after Remind me later, a relaunch neither asks nor checks', async () => {
  await app.close()
  const before = requests.length
  ;({ app, page } = await launch([]))
  await sleep(10_000)
  expect((await boxes(app)).length === 0, `a box appeared: ${(await boxes(app))[0]?.message}`)
  expect(requests.length === before, `the app checked: ${requests.slice(before).join(', ')}`)
})

await check('Help → Check for Updates… offers it again, and Install downloads it', async () => {
  // Without --install the stand-ins fail at once: the first "wasn't updated" gets Try Again.
  const answers = args.install ? ['Install'] : ['Install', 'Try Again', 'Later']
  await app.evaluate((_, answers) => { globalThis.smokeAnswers.push(...answers) }, answers)
  await clickMenu(app, 'Help', 'Check for Updates…')
  await until('the update prompt', async () => (await boxes(app)).length > 0)
  expect((await boxes(app))[0].message === `pgconsole ${nextVersion} is available`, `the prompt says "${(await boxes(app))[0].message}"`)
  await until('the package download', packageRequested, 30_000)
})

if (!args.install) {
  await check("a password prompt that fails at once installs nothing, says it couldn't be shown, and Try Again asks again", async () => {
    await until('the second message', async () => (await boxes(app)).length > 2, 120_000)
    const [, first, second] = await boxes(app)
    for (const message of [first, second]) {
      expect(/wasn't updated/.test(message.message), `the message says "${message.message}"`)
      expect(/The password prompt couldn't be shown\. Close any open menus, then click Try Again\./.test(message.detail), `the detail says "${message.detail}"`)
      expect(message.buttons.join() === 'Try Again,Later', `buttons: ${message.buttons.join(', ')}`)
    }
    const calls = (await readFile(path.join(standIns, 'calls.log'), 'utf8')).trim().split('\n')
    expect(calls.length === 2, `asked for the password ${calls.length} times: ${calls.join(' | ')}`)
    expect((await app.evaluate(({ app }) => app.getVersion())) === currentVersion, 'the version changed')
    return `${first.message}; ${calls.map((c) => c.split(' ')[0]).join(', ')}`
  })
} else {
  let old = new Set()
  await check(`Install puts ${nextVersion} in place`, async () => {
    await Promise.race([app.waitForEvent('close'), sleep(180_000).then(() => { throw new Error('the app did not quit to install') })])
    app = undefined
    // Linux: the old app's helper processes may still be exiting; the restarted app is a new pid.
    old = new Set(updatedAppPids())
    await until(`the installed version to be ${nextVersion}`, () => installedVersion() === nextVersion, 180_000)
  })

  await check(`Install restarts the app as ${nextVersion}, with its servers`, async () => {
    let started = ''
    try {
      const restarted = isWindows ? startedByInstaller : () => updatedAppPids().some((pid) => !old.has(pid))
      await until('the updated app to start', restarted, 60_000)
      if (isWindows) started = startedByInstaller()?.trim() ?? ''
    } catch (err) {
      console.log(`installed version: ${installedVersion() || 'none'}\n${processReport()}`)
      throw err
    }
    await sleep(5000)
    // It runs outside Playwright: stop it, then start it here to look inside.
    for (const pid of updatedAppPids()) {
      try {
        if (isWindows) execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
        else process.kill(pid, 'SIGTERM')
      } catch {
        // already gone: stopping the main process takes its helpers with it
      }
    }
    await until('the updated app to stop', () => updatedAppPids().length === 0, 30_000)
    ;({ app, page } = await launch([]))
    const version = await app.evaluate(({ app }) => app.getVersion())
    expect(version === nextVersion, `the app is ${version}`)
    const { servers } = await rpc(page, 'ListServers', {})
    expect(servers.some((s) => s.name === 'kept through the update'), 'the saved server is gone')
    return `${currentVersion} → ${version}${started ? `; the installer started ${started}` : ''}`
  })
}

finish()

async function finish(abort) {
  if (abort) console.log(`ABORT ${abort}`)
  await app?.close().catch(() => {})
  feed.close()
  await writeAppFile(feedFile, originalFeed).catch((err) => console.log(`could not restore ${feedFile}: ${err.message}`))
  const logs = path.join(dataDir, 'logs')
  for (const file of await readdir(logs).catch(() => [])) {
    if (file.startsWith('updater')) await copyFile(path.join(logs, file), path.join(args.out, file))
  }
  await rm(work, { recursive: true, force: true }).catch(() => {}) // the data folder and the downloaded package
  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length} of ${results.length} checks passed${failed.length ? `; failed: ${failed.map((r) => r.name).join('; ')}` : ''}`)
  process.exit(abort || failed.length ? 1 : 0)
}
