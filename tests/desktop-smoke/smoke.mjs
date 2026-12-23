#!/usr/bin/env node
// Smoke test of a packaged pgconsole desktop app: the installed app on Windows, or
// release/linux-unpacked/pgconsole under `xvfb-run -a` on Linux. Each check passes or
// fails by name, and the exit code is 1 if any failed. Screenshots and the backend logs
// go to --out.
//
//   node tests/desktop-smoke/smoke.mjs --exe <app> --out <dir> [--pg-database pgc_smoke]
//     [--pg-host 127.0.0.1] [--pg-port 5432] [--pg-user pgc_user] [--pg-password pgc-user-pw]
//     [--libreoffice-xlsx <import-fixture.csv saved as .xlsx by LibreOffice>]
//
// The database must be freshly loaded with seed.sql: the run creates the tables
// import_check, and with --libreoffice-xlsx fixture_csv and fixture_xlsx, and the schema
// public_copy; it dumps the database and runs the dump into pgc_restore, which seed.sql
// creates empty. The app runs with
// a fresh temporary data folder, and the AI chat talks to a local stand-in for an
// OpenAI-compatible endpoint, with a fake key.
import { _electron as electron } from 'playwright-core'
import { strFromU8, unzipSync } from 'fflate'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const { values: args } = parseArgs({
  options: {
    exe: { type: 'string' },
    out: { type: 'string' },
    'pg-host': { type: 'string', default: '127.0.0.1' },
    'pg-port': { type: 'string', default: '5432' },
    'pg-user': { type: 'string', default: 'pgc_user' },
    'pg-password': { type: 'string', default: 'pgc-user-pw' },
    'pg-database': { type: 'string', default: 'pgc_smoke' },
    'libreoffice-xlsx': { type: 'string' },
  },
})
if (!args.exe || !args.out) {
  console.error('Usage: node tests/desktop-smoke/smoke.mjs --exe <app> --out <dir> [--pg-database <name>] ...')
  process.exit(2)
}

const isWindows = process.platform === 'win32'
// Linux runs without a keyring (CI-like); Windows protects the key with DPAPI.
const launchArgs = isWindows ? [] : ['--password-store=basic']
const AI_KEY = 'sk-smoke-test-fake-key-0123456789'
const QUERY = 'select name, country from customers order by id'
const AI_SQL = "SELECT name, country FROM customers WHERE country = 'IN';"
const TAB_TEXT = 'select 42 as kept_tab'
const PASSPHRASE = 'smoke-test-passphrase'
// Fits the Windows runner's 1024×768 screen (Windows shrinks a window to the screen), stays
// above the 960×600 minimum, and differs from the 1280×800 default.
const BOUNDS = { x: 20, y: 30, width: 980, height: 640 }

await mkdir(args.out, { recursive: true })
const dataDir = await mkdtemp(path.join(os.tmpdir(), 'pgc-smoke-'))
const env = { ...process.env, PGCONSOLE_DESKTOP_DATA_DIR: dataDir }
// No startup update check, so these checks never depend on GitHub (update.mjs tests updates).
await writeFile(path.join(dataDir, 'updates.json'), JSON.stringify({ checkAtStartup: false, remindAfter: null }))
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
    // Playwright's call log names what it was waiting for.
    const lines = String(err?.message ?? err).split('\n')
    const waiting = lines.find((line) => line.trim().startsWith('- waiting for'))
    console.log(`FAIL ${name}: ${lines[0]}${waiting ? ` (${waiting.trim().slice(2)})` : ''}`)
    if (page) await screenshot(page, `failed-${results.length}`)
  }
}
function expect(condition, message) {
  if (!condition) throw new Error(message)
}

// ---- Helpers

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const accepts = (host, port) => new Promise((resolve) => {
  const socket = net.connect({ host, port })
  socket.setTimeout(2000, () => { socket.destroy(); resolve(false) })
  socket.once('connect', () => { socket.destroy(); resolve(true) })
  socket.once('error', () => resolve(false))
})
const until = async (what, test, timeoutMs = 15_000) => {
  for (const start = Date.now(); Date.now() - start < timeoutMs; await sleep(200)) {
    if (await test()) return
  }
  throw new Error(`timed out waiting for ${what}`)
}

async function launch() {
  const app = await electron.launch({ executablePath: args.exe, args: launchArgs, env, timeout: 60_000 })
  const page = await app.firstWindow()
  page.setDefaultTimeout(15_000)
  await page.waitForLoadState('networkidle')
  return { app, page }
}

// The backend's pid from Electron's process list, and its port from its log. After a
// crash, pass the old pid to wait for the new backend.
async function backend(app, notPid) {
  let found
  await until('the backend', async () => {
    const pid = await app.evaluate(({ app }, notPid) => app.getAppMetrics().find((m) => m.type === 'Utility' && m.name === 'pgconsole backend' && m.pid !== notPid)?.pid, notPid)
    const log = await readFile(path.join(dataDir, 'logs', 'backend.log'), 'utf8').catch(() => '')
    const port = Number([...log.matchAll(/Desktop backend listening on http:\/\/127\.0\.0\.1:(\d+)/g)].at(-1)?.[1])
    found = pid && port ? { pid, port } : undefined
    return found
  })
  return found
}

const appPids = (app) => app.evaluate(({ app }) => app.getAppMetrics().map((m) => m.pid))

// Keyboard shortcuts go through Electron's own input path, as real keys do, so menu
// accelerators fire. (Playwright's keyboard goes through DevTools, which skips them.)
const press = (app, keyCode, modifiers = []) => app.evaluate(({ BrowserWindow }, [keyCode, modifiers]) => {
  const contents = BrowserWindow.getAllWindows()[0].webContents
  contents.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
  contents.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
}, [keyCode, modifiers])

const clickMenu = (app, menuLabel, item) => app.evaluate(({ Menu, BrowserWindow }, [menuLabel, item]) => {
  const window = BrowserWindow.getAllWindows()[0]
  const menu = Menu.getApplicationMenu().items.find((m) => m.label.replace('&', '') === menuLabel)
  const entry = menu.submenu.items.find((i) => i.label === item || i.role?.toLowerCase() === item.toLowerCase())
  entry.click(undefined, window, window.webContents)
}, [menuLabel, item])

async function runQuery(app, page, sql) {
  await page.getByRole('button', { name: 'SQL', exact: true }).click()
  await page.locator('.cm-content').first().click()
  await page.keyboard.type(sql)
  await page.keyboard.press('Escape')
  await press(app, 'Enter', ['control'])
}

const listConnections = (page) => page.evaluate(() => fetch('/connection.v1.ConnectionService/ListConnections', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
}).then((r) => r.json()).then((r) => r.connections ?? []))

const screenshot = (page, name) => page.screenshot({ path: path.join(args.out, `${name}.png`) }).catch(() => {})

// A local stand-in for an OpenAI-compatible endpoint: one model, fixed SQL answers.
const ai = createServer((req, res) => {
  res.setHeader('content-type', 'application/json')
  if (req.url === '/v1/models') return res.end(JSON.stringify({ object: 'list', data: [{ id: 'smoke-sql', object: 'model' }] }))
  req.resume()
  req.on('end', () => res.end(JSON.stringify({
    id: 'chatcmpl-smoke', object: 'chat.completion', created: 1, model: 'smoke-sql',
    choices: [{ index: 0, message: { role: 'assistant', content: AI_SQL }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  })))
}).listen(0, '127.0.0.1')
await new Promise((resolve) => ai.once('listening', resolve))

// ---- The run

let app
let page
let firstBackend
let connectionId

await check('the app starts in its own window at app://pgconsole', async () => {
  ;({ app, page } = await launch())
  const info = await app.evaluate(({ app, BrowserWindow }) => {
    const windows = BrowserWindow.getAllWindows()
    return { windows: windows.length, title: windows[0].getTitle(), url: windows[0].webContents.getURL(), packaged: app.isPackaged, version: app.getVersion() }
  })
  expect(info.windows === 1 && info.title === 'pgconsole', `windows ${info.windows}, title ${info.title}`)
  expect(info.url === 'app://pgconsole/', `url ${info.url}`)
  expect(info.packaged, 'app.isPackaged is false')
  return `pgconsole ${info.version}`
})
// Nothing else means anything if this isn't the pgconsole app.
if (!results.at(-1).ok) await finish('the app did not start as pgconsole')

await check('first run shows the empty state', async () => {
  await page.getByText('No servers yet').waitFor()
  await screenshot(page, '1-first-run')
})

await check('the packaged app has no developer tools', async () => {
  const view = await app.evaluate(({ Menu }) => Menu.getApplicationMenu().items.find((m) => m.label === '&View').submenu.items.map((i) => i.label))
  expect(!view.includes('Toggle Developer Tools'), `View menu: ${view.join(', ')}`)
  await press(app, 'I', ['control', 'shift'])
  await sleep(500)
  expect(!(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.isDevToolsOpened())), 'Ctrl+Shift+I opened them')
})

await check('About shows the app, Electron, Chromium and Node versions', async () => {
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async (...shown) => { globalThis.smokeAbout = shown.at(-1); return { response: 0, checkboxChecked: false } }
  })
  await clickMenu(app, 'Help', 'About pgconsole')
  const { about, expected } = await app.evaluate(({ app }) => ({ about: globalThis.smokeAbout, expected: { version: app.getVersion(), ...process.versions } }))
  expect(about?.message === `pgconsole ${expected.version}`, `message ${about?.message}`)
  expect(about.detail === `Electron ${expected.electron}\nChromium ${expected.chrome}\nNode ${expected.node}`, `detail ${about.detail}`)
  return about.message
})

await check('the backend listens on 127.0.0.1 only and refuses requests without the token', async () => {
  firstBackend = await backend(app)
  const status = await fetch(`http://127.0.0.1:${firstBackend.port}/api/setting`).then((r) => r.status)
  expect(status === 403, `status without the token: ${status}`)
  const outside = Object.values(os.networkInterfaces()).flat().find((i) => i.family === 'IPv4' && !i.internal)?.address
  if (outside) expect(!(await accepts(outside, firstBackend.port)), `the port answers on ${outside}`)
  return outside ? `not on ${outside}` : 'no other network address to try'
})

await check(isWindows ? 'the data key is protected by Windows (DPAPI)' : 'without a keyring the data key falls back to secret.key', async () => {
  const files = (await readdir(dataDir)).filter((f) => f.startsWith('secret.key'))
  if (isWindows) {
    expect(files.join() === 'secret.key.os', `key files: ${files.join(', ')}`)
  } else {
    const log = await readFile(path.join(dataDir, 'logs', 'backend.log'), 'utf8')
    expect(files.join() === 'secret.key', `key files: ${files.join(', ')}`)
    expect(log.includes('[desktop] No system keyring is available'), 'no keyring warning in the log')
  }
  return files.join()
})

await check('a server can be added in Settings', async () => {
  await page.getByRole('button', { name: 'Add server' }).first().click()
  await page.locator('#server-host').fill(args['pg-host'])
  await page.locator('#server-port').fill(args['pg-port'])
  await page.locator('#server-username').fill(args['pg-user'])
  await page.locator('#server-password').fill(args['pg-password'])
  await page.locator('button[type=submit]').click()
  await page.getByText(/databases? found/).first().waitFor({ timeout: 30_000 })
  await page.keyboard.press('Escape')
})

await check(`a query on ${args['pg-database']} runs with Ctrl+Enter`, async () => {
  const { connections } = await page.evaluate(() => fetch('/connection.v1.ConnectionService/ListConnections', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  }).then((r) => r.json()))
  const connection = connections.find((c) => c.id.endsWith(`/${args['pg-database']}`))
  expect(connection, `no connection for ${args['pg-database']}: ${connections.map((c) => c.id).join(', ')}`)
  connectionId = connection.id
  await page.goto(`app://pgconsole/?connectionId=${encodeURIComponent(connectionId)}`)
  await page.waitForLoadState('networkidle')
  await runQuery(app, page, QUERY)
  await page.getByText('3 rows').first().waitFor()
  expect(/Asha[\s\S]*Ben[\s\S]*Chen/.test(await page.locator('body').innerText()), 'Asha, Ben and Chen not shown')
  await screenshot(page, '2-query')
})

await check("the results grid's Export menu writes the rows to Excel", async () => {
  const file = path.resolve(args.out, 'grid-export.xlsx')  // Windows refuses a relative download path
  await app.evaluate(({ session }, file) => {
    globalThis.smokeDownload = undefined
    session.defaultSession.once('will-download', (_event, item) => {
      item.setSavePath(file)
      item.once('done', (_e, state) => { globalThis.smokeDownload = { state, filename: item.getFilename() } })
    })
  }, file)
  await page.getByTitle('Export results').click()
  await page.getByRole('menuitem', { name: 'Excel' }).click()
  await until('the Excel file', () => app.evaluate(() => globalThis.smokeDownload))
  const download = await app.evaluate(() => globalThis.smokeDownload)
  expect(download.state === 'completed', `the download ended ${download.state}`)
  expect(/^export-\d{8}-\d{6}\.xlsx$/.test(download.filename), `file name ${download.filename}`)
  const sheet = strFromU8(unzipSync(await readFile(file))['xl/worksheets/sheet1.xml'])
  for (const text of ['name', 'country', 'Asha', 'Ben', 'Chen', 'IN']) {
    expect(sheet.includes(`<t xml:space="preserve">${text}</t>`), `the sheet has no ${text}`)
  }
  return download.filename
})

// File exports (desktop only). The Save dialog and Show in Folder are replaced in the main
// process: the dialog answers with its default file name in --out, and Show in Folder is
// recorded.
const EXPORT_CSV = [
  'id,label,amount,data,doc,tags',
  '1,plain,123456789012345678901234567890,\\x00ff,"{""a"": 1}","{x,y}"',
  '2,"say ""hi"", then\nleave",,,"[1, ""two""]",{}',
  "3,'=Grüße 👋,-0.5,\\xdeadbeef,,",
].join('\r\n')
const exportsDir = path.resolve(args.out)
const treeItem = (name) => page.locator('div.group.w-full > span.flex-1').filter({ hasText: new RegExp(`^${name}$`) }).first()
let exportedCsv

// Picks the format in the export dialog and exports; returns the written file's path.
async function exportToFile(format, notice) {
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('radio', { name: format }).click()
  await dialog.getByRole('button', { name: 'Export…' }).click()
  const text = await page.getByText(notice).first().innerText()
  return path.join(exportsDir, text.match(notice)[1])
}

async function exportTable(table, format, notice) {
  await treeItem(table).click({ button: 'right' })
  await page.getByRole('button', { name: 'Export…' }).click()
  return exportToFile(format, notice)
}

await check('a table exports to CSV from the object tree, and Show in Folder shows the file', async () => {
  await app.evaluate(({ dialog, shell }, [dir, sep]) => {
    globalThis.smokeShown = []
    dialog.showSaveDialog = async (_window, options) => ({ canceled: false, filePath: dir + sep + options.defaultPath.split(/[\\/]/).pop() })
    shell.showItemInFolder = (file) => globalThis.smokeShown.push(file)
  }, [exportsDir, path.sep])
  const file = await exportTable('export_check', 'CSV', /Exported 3 rows to (public_export_check_\d{4}-\d{2}-\d{2}\.csv)/)
  const csv = await readFile(file, 'utf8')
  expect(csv === EXPORT_CSV, `the CSV differs: ${JSON.stringify(csv)}`)
  exportedCsv = file
  await page.getByRole('button', { name: 'Show in Folder' }).first().click()
  await until('Show in Folder', () => app.evaluate(() => globalThis.smokeShown.length > 0), 5000)
  const shown = await app.evaluate(() => globalThis.smokeShown)
  expect(shown.length === 1 && shown[0] === file, `Show in Folder showed ${shown.join(', ')}`)
  return path.basename(file)
})

await check('the same table exports to Excel', async () => {
  const file = await exportTable('export_check', 'Excel', /Exported 3 rows to (public_export_check_\d{4}-\d{2}-\d{2}\.xlsx)/)
  const zip = unzipSync(await readFile(file))
  expect(strFromU8(zip['xl/workbook.xml']).includes('name="export_check"'), 'the sheet is not named export_check')
  const sheet = strFromU8(zip['xl/worksheets/sheet1.xml'])
  for (const text of ['plain', '123456789012345678901234567890', 'say "hi", then\nleave', '=Grüße 👋', '{"a": 1}', '\\x00ff', '{x,y}']) {
    expect(sheet.includes(`<t xml:space="preserve">${text}</t>`), `the sheet has no ${JSON.stringify(text)}`)
  }
  expect(sheet.includes('<v>-0.5</v>'), 'the sheet has no number cell -0.5')
  return path.basename(file)
})

await check('Export Query to File… writes a filtered query to JSON', async () => {
  await page.mouse.move(640, 600)  // off the header's tooltip
  await runQuery(app, page, 'select id, label, amount from export_check where id >= 2 order by id')
  await page.getByText('2 rows').first().waitFor()
  // The menu item appears once the result's SQL has been parsed as one SELECT.
  await until('Export Query to File…', async () => {
    await page.getByTitle('Export results').click()
    await page.getByRole('menuitem').first().waitFor()
    if (await page.getByRole('menuitem', { name: 'Export Query to File…' }).count()) return true
    await page.keyboard.press('Escape')
    await page.getByRole('menuitem').first().waitFor({ state: 'detached' })
    return false
  }, 10_000)
  await page.getByRole('menuitem', { name: 'Export Query to File…' }).click()
  const file = await exportToFile('JSON', /Exported 2 rows to (query_\d{4}-\d{2}-\d{2}\.json)/)
  const rows = JSON.parse(await readFile(file, 'utf8'))
  const expected = [{ id: 2, label: 'say "hi", then\nleave', amount: null }, { id: 3, label: '=Grüße 👋', amount: -0.5 }]
  expect(JSON.stringify(rows) === JSON.stringify(expected), `the JSON differs: ${JSON.stringify(rows)}`)
  return path.basename(file)
})

// File imports (desktop only). The Open dialog is replaced in the main process and answers
// with the file given. A query run in the app compares the imported rows with their source.
const FIXTURE_CSV = fileURLToPath(new URL('./import-fixture.csv', import.meta.url))

// Opens the import dialog from a context menu and chooses the file; returns the dialog once
// it shows the file's first rows.
async function openImport(openMenu, menuItem, file) {
  // Notices from earlier checks can cover the dialog's buttons. (One may close by itself
  // meanwhile, so a close button that's gone isn't waited for.)
  for (const close of await page.locator('[data-slot="toast-close"]').all()) await close.click({ timeout: 2000 }).catch(() => {})
  await app.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
  }, file)
  await openMenu()
  await page.getByRole('button', { name: menuItem }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Choose File…' }).click()
  await dialog.getByRole('cell').first().waitFor()
  return dialog
}

// Imports a 3-row file into a new table in public, with some types changed by column number
// (from 1); returns the columns' types as imported.
async function importIntoNewTable(file, table, types = {}) {
  const dialog = await openImport(() => page.locator('button').filter({ hasText: /^Tables\s*\d+$/ }).first().click({ button: 'right' }), 'Import into New Table…', file)
  await dialog.locator('#import-table-name').fill(table)
  const typeOf = (n) => dialog.getByRole('textbox', { name: `Type of column ${n}`, exact: true })
  for (const [n, type] of Object.entries(types)) await typeOf(n).fill(type)
  const imported = []
  for (let n = 1; await typeOf(n).count(); n++) imported.push(await typeOf(n).inputValue())
  await dialog.getByRole('button', { name: 'Import', exact: true }).click()
  await page.getByText(`Imported 3 rows into public.${table}`).first().waitFor()
  await treeItem(table).waitFor()
  return imported
}

// Counts the rows of `source` that `copy` lacks and the other way round, with a query in
// the app; both must be 0.
async function compareTables(label, source, copy) {
  await runQuery(app, page, `select '${label}: ' || (select count(*) from (table ${source} except all table ${copy}) a) || ' missing, ' || (select count(*) from (table ${copy} except all table ${source}) b) || ' extra' as verdict`)
  const verdict = await page.getByText(new RegExp(`^${label}: \\d+ missing, \\d+ extra$`)).first().innerText()
  expect(verdict === `${label}: 0 missing, 0 extra`, verdict)
}

await check("the table's CSV export imports into a new table, with two types changed, and holds the same rows", async () => {
  expect(exportedCsv, 'the CSV export check wrote no file')
  const types = await importIntoNewTable(exportedCsv, 'import_check', { 4: 'bytea', 6: 'text[]' })
  await compareTables('new table', 'export_check', 'import_check')
  return types.join(', ')
})

await check('the same CSV goes back into a copy of the table with Replace, which leaves exactly its rows', async () => {
  expect(exportedCsv, 'the CSV export check wrote no file')
  const dialog = await openImport(() => treeItem('import_copy').click({ button: 'right' }), 'Import…', exportedCsv)
  await dialog.getByRole('radio', { name: 'Replace' }).click()
  await dialog.getByRole('button', { name: 'Import', exact: true }).click()
  await page.getByText('Imported 3 rows into public.import_copy').first().waitFor()
  await compareTables('copy', 'export_check', 'import_copy')
})

// A workbook another program saved: the CI's Linux job has LibreOffice save
// import-fixture.csv as .xlsx.
if (args['libreoffice-xlsx']) {
  await check('a workbook LibreOffice saved from a CSV imports with the types and values of the CSV', async () => {
    const fromCsv = await importIntoNewTable(FIXTURE_CSV, 'fixture_csv')
    const fromXlsx = await importIntoNewTable(path.resolve(args['libreoffice-xlsx']), 'fixture_xlsx')
    expect(fromXlsx.join() === fromCsv.join(), `types from the CSV: ${fromCsv.join(', ')}; from the workbook: ${fromXlsx.join(', ')}`)
    await compareTables('workbook', 'fixture_csv', 'fixture_xlsx')
    return fromXlsx.join(', ')
  })
} else {
  console.log('SKIP a workbook LibreOffice saved (no --libreoffice-xlsx)')
}

// SQL files (desktop only): a file opened from the File menu keeps its BOM and CRLF when
// saved; File → Dump SQL File… dumps the database with pg_dump, and File → Run SQL File…
// runs the dump into the empty pgc_restore. The Open and Save dialogs are replaced.
const openWith = (file) => app.evaluate(({ dialog }, file) => {
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
}, file)
const editorUrl = (id) => `app://pgconsole/?connectionId=${encodeURIComponent(id)}`
const DIGEST_SQL = (label) => `select '${label}: ' || md5(string_agg(x, '|' order by x)) as digest from (`
  + ['customers', 'orders', 'export_check', 'import_copy'].map((t) => `select '${t} ' || t::text as x from ${t} t`).join(' union all ')
  + ') s'
async function digest(label) {
  await runQuery(app, page, DIGEST_SQL(label))
  return page.getByText(new RegExp(`^${label}: [0-9a-f]{32}$`)).first().innerText().then((text) => text.split(': ')[1])
}
let dumpFile

await check('File → Open… opens a SQL file with a BOM and CRLF, and Ctrl+S keeps both', async () => {
  const BOM = Buffer.from([0xef, 0xbb, 0xbf])
  const file = path.join(exportsDir, 'smoke-open.sql')
  await writeFile(file, Buffer.concat([BOM, Buffer.from('select 1 as opened;\r\nselect 2;\r\n')]))
  await openWith(file)
  await clickMenu(app, 'File', 'Open…')
  await page.locator('span.truncate').filter({ hasText: /^smoke-open\.sql$/ }).first().waitFor()
  await page.locator('.cm-content').first().click()
  await page.keyboard.press('Control+End')
  await page.keyboard.type('-- edited')
  await until('●', async () => (await page.locator('[aria-label="Unsaved changes"]').count()) > 0)
  await press(app, 'S', ['control'])
  await until('the save', async () => (await readFile(file)).includes('-- edited'))
  await until('● to go', async () => (await page.locator('[aria-label="Unsaved changes"]').count()) === 0)
  const bytes = await readFile(file)
  const text = bytes.subarray(3).toString('utf8')
  expect(bytes.subarray(0, 3).equals(BOM), 'the BOM was lost')
  expect(text.split('\n').length === text.split('\r\n').length, `a line lost its CR: ${JSON.stringify(text)}`)
  return JSON.stringify(text)
})

await check(`File → Dump SQL File… dumps ${args['pg-database']}, and Show in Folder shows the file`, async () => {
  await app.evaluate(({ dialog, shell }, [dir, sep]) => {
    globalThis.smokeShown = []
    dialog.showSaveDialog = async (_window, options) => ({ canceled: false, filePath: dir + sep + options.defaultPath.split(/[\\/]/).pop() })
    shell.showItemInFolder = (file) => globalThis.smokeShown.push(file)
  }, [exportsDir, path.sep])
  await clickMenu(app, 'File', 'Dump SQL File…')
  await page.getByRole('dialog').filter({ hasText: 'Dump SQL File' }).getByRole('button', { name: 'Dump…' }).click()
  const pattern = new RegExp(`Dumped ${args['pg-database']} to (${args['pg-database']}_\\d{4}-\\d{2}-\\d{2}\\.sql) \\(`)
  const notice = page.getByText(pattern).first()
  await notice.waitFor({ timeout: 60_000 })
  dumpFile = path.join(exportsDir, (await notice.innerText()).match(pattern)[1])
  await page.getByRole('button', { name: 'Show in Folder' }).first().click()
  await until('Show in Folder', () => app.evaluate(() => globalThis.smokeShown.length > 0), 5000)
  const shown = await app.evaluate(() => globalThis.smokeShown)
  expect(shown.includes(dumpFile), `Show in Folder showed ${shown.join(', ')}`)
  const sql = await readFile(dumpFile, 'utf8')
  const dumpedBy = Number(sql.match(/Dumped by pg_dump version (\d+)/)?.[1])
  const server = Number(sql.match(/Dumped from database version (\d+)/)?.[1])
  // Windows: the bundled pg_dump 19, though the runner has PostgreSQL 17 installed too.
  if (isWindows) expect(dumpedBy === 19, `dumped by pg_dump ${dumpedBy}, not the bundled 19`)
  expect(dumpedBy >= server, `pg_dump ${dumpedBy} for a ${server} server`)
  return `${path.basename(dumpFile)}: pg_dump ${dumpedBy}, server ${server}, ${sql.length} bytes`
})

await check('File → Run SQL File… runs the dump into pgc_restore in one transaction, with the same rows', async () => {
  expect(dumpFile, 'the dump check wrote no file')
  const restore = (await listConnections(page)).find((c) => c.id.endsWith('/pgc_restore'))
  expect(restore, 'no pgc_restore database')
  await page.goto(editorUrl(restore.id))
  await page.waitForLoadState('networkidle')
  await openWith(dumpFile)
  await clickMenu(app, 'File', 'Run SQL File…')
  await page.getByRole('dialog').filter({ hasText: 'Run SQL File' }).getByRole('button', { name: 'Run', exact: true }).click()
  const notice = page.getByText(/Ran [\d,]+ statements? on pgc_restore|Couldn't run \S+ on pgc_restore/).first()
  await notice.waitFor({ timeout: 60_000 })
  const ran = await notice.innerText()
  expect(ran.startsWith('Ran') && !ran.includes('failed'), `${ran}: ${await page.getByText(/Nothing was changed|Line \d+/).first().innerText().catch(() => '')}`)
  const restored = await digest('restored')
  await page.goto(editorUrl(connectionId))
  await page.waitForLoadState('networkidle')
  const original = await digest('original')
  expect(restored === original, `pgc_restore ${restored}, ${args['pg-database']} ${original}`)
  return `${ran}; md5 ${original} in both`
})

// Data migration: public → public_copy in the same database, every table, from the Tables
// heading; then Tools → Data Migration… opens the dialog.
await check('Data Migration… on the Tables heading copies public to public_copy, with Select All', async () => {
  await page.locator('button').filter({ hasText: /^Tables\s*\d+$/ }).first().click({ button: 'right' })
  await page.getByRole('button', { name: 'Data Migration…' }).click()
  const dialog = page.getByRole('dialog').filter({ hasText: 'Data Migration' })
  await dialog.getByText('1. Source and target').waitFor()
  const server = (await dialog.getByRole('combobox', { name: 'Source server' }).innerText()).trim()
  await dialog.getByRole('combobox', { name: 'Target server' }).click()
  await page.getByRole('option', { name: server, exact: true }).click()
  await dialog.getByRole('combobox', { name: 'Target database' }).click()
  await page.getByRole('option', { name: args['pg-database'], exact: true }).click()
  const target = await dialog.getByRole('textbox', { name: 'Target schema for public', exact: true }).inputValue()
  expect(target === 'public_copy', `the target schema is ${target}`)
  await dialog.getByRole('button', { name: 'Next' }).click()
  await dialog.getByRole('checkbox', { name: 'All tables in public', exact: true }).click()
  await dialog.getByRole('button', { name: 'Review' }).click()
  await dialog.getByText('3. Review').waitFor()
  const start = dialog.getByRole('button', { name: 'Start' })
  await until('Start to be enabled', () => start.isEnabled(), 30_000)
  await start.click()
  const notice = page.getByText(/Migrated \d+ tables?, [\d,]+ rows? to /).first()
  await notice.waitFor({ timeout: 60_000 })
  for (const table of ['customers', 'orders', 'export_check', 'import_copy']) {
    await compareTables(table, table, `public_copy.${table}`)
  }
  await runQuery(app, page, "select 'fk: ' || string_agg(conrelid::regclass || ' > ' || confrelid::regclass, ', ') as fks from pg_constraint where contype = 'f' and connamespace = 'public_copy'::regnamespace")
  const fks = await page.getByText(/^fk: /).first().innerText()
  expect(fks.includes('public_copy.orders > public_copy.customers'), fks)
  return `${await notice.innerText().catch(() => 'notice gone')}; ${fks}`
})

await check('Tools → Data Migration… opens the dialog', async () => {
  await clickMenu(app, 'Tools', 'Data Migration…')
  const dialog = page.getByRole('dialog').filter({ hasText: 'Data Migration' })
  await dialog.getByText('1. Source and target').waitFor()
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'detached' })
})

await check('File → Settings and Ctrl+, open Settings without a reload', async () => {
  await page.evaluate(() => { window.smokeMarker = true })
  await clickMenu(app, 'File', 'Settings…')
  await until('/settings from the menu', () => page.evaluate(() => location.pathname === '/settings'), 5000)
  await page.evaluate(() => history.back())
  await until('the editor', () => page.evaluate(() => location.pathname === '/'), 5000)
  await page.locator('.cm-content').first().click()
  await press(app, ',', ['control'])
  await until('/settings from Ctrl+,', () => page.evaluate(() => location.pathname === '/settings'), 5000)
  expect(await page.evaluate(() => window.smokeMarker === true), 'the page reloaded')
})

await check('an OpenAI-compatible AI provider can be added, with its model list', async () => {
  const dialog = page.locator('[role=dialog]:has(#ai-model)')
  await page.getByRole('button', { name: 'Add provider' }).click()
  await dialog.waitFor()
  await page.locator('#ai-vendor').click()
  await page.getByRole('option', { name: 'OpenAI-compatible', exact: true }).click()
  await page.locator('#ai-base_url').fill(`http://127.0.0.1:${ai.address().port}/v1`)
  await page.locator('#ai-api_key').fill(AI_KEY)
  await page.locator('#ai-api_key').blur()
  await page.locator('#ai-model').click()
  await page.getByRole('option', { name: 'smoke-sql' }).first().click()
  await dialog.locator('button[type=submit]').click()
  await dialog.waitFor({ state: 'detached' })
  await screenshot(page, '3-settings')
})

await check('the AI chat answers with SQL that runs', async () => {
  await page.evaluate(() => history.back())
  await until('the editor', () => page.evaluate(() => location.pathname === '/'), 5000)
  await page.getByRole('button', { name: 'Chat', exact: true }).click()
  await page.locator('textarea[placeholder="Describe the query you need..."]').fill('List the customers with their country')
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => [...document.querySelectorAll('pre')].some((p) => /country = 'IN'/i.test(p.innerText)))
  await page.locator('button:has(svg.lucide-play)').last().click()
  // Only the AI's query returns one row; the earlier query returned three.
  await page.getByText('1 row').first().waitFor()
  expect(!(await page.locator('body').innerText()).includes('Chen'), 'the results still show the earlier query')
  await screenshot(page, '4-ai-chat')
})

// The server comes back under a new id, so later checks use the new connectionId. On a
// failure the editor is reopened, so the checks after this one still run.
await check('servers export with an encrypted password and import back, and the query runs', async () => {
  const exportPath = path.join(dataDir, 'smoke-servers-export.json')
  try {
    await app.evaluate(({ session }, file) => {
      globalThis.smokeDownload = undefined
      session.defaultSession.once('will-download', (_event, item) => {
        item.setSavePath(file)
        item.once('done', (_e, state) => { globalThis.smokeDownload = { state, filename: item.getFilename() } })
      })
    }, exportPath)
    await clickMenu(app, 'File', 'Settings…')
    await until('/settings', () => page.evaluate(() => location.pathname === '/settings'), 5000)

    await page.getByRole('button', { name: 'Export', exact: true }).click()
    const exporting = page.locator('[role=dialog]').filter({ hasText: 'Export servers' })
    await exporting.getByText('Include passwords').click()
    await exporting.getByLabel('Passphrase', { exact: true }).fill(PASSPHRASE)
    await exporting.getByLabel('Confirm passphrase').fill(PASSPHRASE)
    await screenshot(page, '5-export')
    await exporting.getByRole('button', { name: 'Export', exact: true }).click()
    await until('the export file', () => app.evaluate(() => globalThis.smokeDownload))
    const download = await app.evaluate(() => globalThis.smokeDownload)
    expect(download.state === 'completed', `the download ended ${download.state}`)
    expect(/^pgconsole-servers-\d{4}-\d{2}-\d{2}\.json$/.test(download.filename), `file name ${download.filename}`)
    const content = await readFile(exportPath, 'utf8')
    const file = JSON.parse(content)
    expect(file.format === 'pgconsole-servers' && file.servers.some((s) => s.host === args['pg-host']), 'the file has no smoke server')
    expect(file.passwords, 'the file has no passwords block')
    expect(!content.includes(args['pg-password']), 'the file has the password in plain text')
    await page.keyboard.press('Escape')

    await page.getByRole('button', { name: 'Delete', exact: true }).first().click()
    await page.getByRole('button', { name: 'Delete server' }).click()
    await until('the server to be deleted', async () => !(await listConnections(page)).some((c) => c.id === connectionId))

    await page.getByRole('button', { name: 'Import', exact: true }).click()
    const importing = page.locator('[role=dialog]').filter({ hasText: 'Import servers' })
    await importing.locator('input[type=file]').setInputFiles(exportPath)
    await importing.getByLabel('Passphrase', { exact: true }).fill(PASSPHRASE)
    await importing.getByRole('button', { name: 'Import', exact: true }).click()
    let imported
    await until('the imported server', async () => {
      imported = (await listConnections(page)).find((c) => c.id.endsWith(`/${args['pg-database']}`))
      return imported
    })
    await screenshot(page, '6-import')
    expect(imported.id !== connectionId, 'the imported server kept the old id')
    connectionId = imported.id
    await page.keyboard.press('Escape')

    await page.goto(`app://pgconsole/?connectionId=${encodeURIComponent(connectionId)}`)
    await page.waitForLoadState('networkidle')
    await runQuery(app, page, QUERY)
    await page.getByText('3 rows').first().waitFor()
    return `${download.filename}; ${connectionId}`
  } catch (err) {
    await page.keyboard.press('Escape').catch(() => {})
    await page.goto(`app://pgconsole/?connectionId=${encodeURIComponent(connectionId)}`).catch(() => {})
    await page.waitForLoadState('networkidle').catch(() => {})
    throw err
  }
})

await check('settings.json keeps the password and API key encrypted', async () => {
  const settings = await readFile(path.join(dataDir, 'settings.json'), 'utf8')
  expect(!settings.includes(args['pg-password']), 'the server password is in plain text')
  expect(!settings.includes(AI_KEY), 'the API key is in plain text')
})

await check('a second launch exits and leaves one window', async () => {
  await app.evaluate(({ app }) => { globalThis.smokeSecond = 0; app.on('second-instance', () => { globalThis.smokeSecond++ }) })
  const second = spawn(args.exe, launchArgs, { env, stdio: 'ignore' })
  const code = await Promise.race([new Promise((resolve) => second.once('exit', resolve)), sleep(20_000).then(() => 'still running')])
  if (code === 'still running') second.kill()
  expect(code === 0, `second launch: ${code}`)
  await until('the first app to notice', () => app.evaluate(() => globalThis.smokeSecond === 1), 5000)
  expect((await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)) === 1, 'more than one window')
})

await check('a crashed backend shows the dialog, and Restart brings the app back with the tab', async () => {
  await runQuery(app, page, TAB_TEXT)
  await page.getByText('1 row').first().waitFor()
  await app.evaluate(({ dialog }) => {
    globalThis.smokeCrash = []
    dialog.showMessageBox = async (...shown) => { globalThis.smokeCrash.push(shown.at(-1).message); return { response: 0, checkboxChecked: false } }
  })
  const before = await backend(app)
  await page.evaluate(() => { window.smokeMarker = true })
  process.kill(before.pid, 'SIGKILL')
  await until('the crash dialog', () => app.evaluate(() => globalThis.smokeCrash.length === 1))
  const after = await backend(app, before.pid)
  await until('the window to reload', () => page.evaluate(() => window.smokeMarker !== true).catch(() => false))
  await page.waitForLoadState('networkidle')
  expect((await app.evaluate(() => globalThis.smokeCrash))[0] === "pgconsole's backend stopped", 'unexpected dialog')
  expect((await page.locator('.cm-content').first().textContent()).includes(TAB_TEXT), 'the editor tab was lost')
  await page.locator('.cm-content').first().click()
  await press(app, 'Enter', ['control'])
  await page.getByText('1 row').first().waitFor()
  await screenshot(page, '7-after-restart')
  return `backend ${before.pid} → ${after.pid}`
})

await check('File → Quit leaves no process and closes the port', async () => {
  await app.evaluate(({ BrowserWindow }, bounds) => BrowserWindow.getAllWindows()[0].setBounds(bounds), BOUNDS)
  await sleep(500)
  const pids = await appPids(app)
  const { port } = await backend(app)
  const closed = app.waitForEvent('close')
  await clickMenu(app, 'File', 'quit')
  await Promise.race([closed, sleep(10_000).then(() => { throw new Error('the app did not exit within 10 s') })])
  await until('every app process to exit', () => pids.every((pid) => !alive(pid)), 5000)
  expect(!(await accepts('127.0.0.1', port)), `port ${port} still accepts connections`)
  app = undefined
})

await check('a relaunch restores the window size and the editor tab', async () => {
  ;({ app, page } = await launch())
  const bounds = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBounds())
  expect(bounds.width === BOUNDS.width && bounds.height === BOUNDS.height, `size ${bounds.width}×${bounds.height}`)
  // Editor tabs are kept per database, so open the one the tab was written in.
  await page.goto(`app://pgconsole/?connectionId=${encodeURIComponent(connectionId)}`)
  await page.locator('.cm-content').first().waitFor()
  expect((await page.locator('.cm-content').first().textContent()).includes(TAB_TEXT), 'the editor tab was lost')
  const pids = await appPids(app)
  await app.close()
  app = undefined
  await until('every app process to exit', () => pids.every((pid) => !alive(pid)), 5000)
  return `${bounds.width}×${bounds.height} at ${bounds.x},${bounds.y}`
})

// A quit while app://pgconsole is still loading (a quick close, or a logout's SIGTERM) must
// just quit, not show a blocking "couldn't start" box.
await check('quitting during startup exits without an error box', async () => {
  const quitter = await electron.launch({ executablePath: args.exe, args: launchArgs, env, timeout: 60_000 })
  await quitter.firstWindow()
  const { loading, pids } = await quitter.evaluate(({ app, BrowserWindow }) => {
    const loading = BrowserWindow.getAllWindows().some((window) => window.webContents.isLoading())
    setImmediate(() => app.quit())
    return { loading, pids: app.getAppMetrics().map((m) => m.pid) }
  })
  const exited = await Promise.race([quitter.waitForEvent('close').then(() => true), sleep(10_000).then(() => false)])
  if (!exited) process.kill(quitter.process().pid, 'SIGKILL')
  expect(loading, 'the page had already loaded, so the quit came too late to test this')
  expect(exited, 'the app did not exit within 10 s')
  await until('every app process to exit', () => pids.every((pid) => !alive(pid)), 5000)
  return 'quit while app://pgconsole was loading'
})

await check('the backend logs hold no key, password, API key, passphrase or token', async () => {
  const logs = (await readdir(path.join(dataDir, 'logs'))).filter((f) => f.endsWith('.log'))
  const plainKey = existsSync(path.join(dataDir, 'secret.key')) ? (await readFile(path.join(dataDir, 'secret.key'), 'utf8')).trim() : undefined
  for (const file of logs) {
    const text = await readFile(path.join(dataDir, 'logs', file), 'utf8')
    expect(!text.includes(args['pg-password']), `${file} has the server password`)
    expect(!text.includes(AI_KEY), `${file} has the API key`)
    expect(!text.includes(PASSPHRASE), `${file} has the export passphrase`)
    expect(!plainKey || !text.includes(plainKey), `${file} has the data key`)
    expect(!/[A-Za-z0-9_-]{43}/.test(text), `${file} has a token-shaped string`)
    await copyFile(path.join(dataDir, 'logs', file), path.join(args.out, file))
  }
  return logs.join(', ')
})

finish()

async function finish(abort) {
  if (abort) console.log(`ABORT ${abort}`)
  await app?.close().catch(() => {})
  ai.close()
  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length} of ${results.length} checks passed${failed.length ? `; failed: ${failed.map((r) => r.name).join('; ')}` : ''}`)
  process.exit(abort || failed.length ? 1 : 0)
}
