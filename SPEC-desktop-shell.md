# Spec: desktop-shell

Module of [CAPABILITY-MAP.md](CAPABILITY-MAP.md). Depends on `settings-store` (implemented);
uses the Settings UI from `server-connections` and `ai-provider-settings` (implemented).
Status: **Approved 2026-12-21.**

## Objective

Make pgconsole a real desktop application, like NexQ: it opens in its own window with
its own taskbar icon and native menus, not in a browser tab. The backend runs inside the
app, and nothing else on the machine, a browser included, can use it. Saved passwords
and API keys are protected by the operating system.

This module delivers the app itself and a packaged Linux build to prove packaging
works. The Windows installer and GitHub Releases come next, in `release-windows`.

### User stories

1. I start pgconsole. One window opens with the first-run screen. I add a server in
   Settings and work as I do in the browser version today.
2. I start pgconsole a second time by accident. The window I already have comes to the
   front; no second copy starts.
3. I close the app and open it again. My servers, AI providers, editor tabs and the
   window's size and position are as I left them.
4. Somebody on my machine opens `http://127.0.0.1:<port>` in a browser. They get an
   error page, not my databases.
5. Someone copies my `settings.json` and key files to another computer or user
   account. The passwords and API keys in it can't be decrypted there.
6. I click a documentation link. It opens in my normal browser, not inside pgconsole.

## Scope

**In:**
- Electron main process: single instance, window, native menus, lifecycle.
- The backend in an Electron utility process, started from the existing
  `dist/server.mjs` with a new `--desktop` flag.
- A per-launch token that every request to the backend must carry.
- OS-protected secrets: the settings key is wrapped by Electron `safeStorage`.
- A minimal preload (one event: "open Settings" from the menu) and the matching
  listener in the frontend.
- Backend logs in the app's data folder; a dialog if the backend stops.
- Build scripts, `pnpm desktop` for local runs, and an unpacked Linux package
  (`electron-builder --dir`) to prove the packaged app runs.

**Out:**
- The Windows installer, `.deb`, release CI and code signing (`release-windows`,
  `release-linux`).
- Auto-update (`release-autoupdate`).
- macOS.
- A tray icon, system notifications, a splash screen.
- Frontend hot reload inside Electron: `pnpm desktop` runs a fresh build.
- TOML and demo mode in the desktop app. They keep working from the command line
  (`node dist/server.mjs --config …` / `--demo`), unchanged.
- Native file dialogs for `sql-files` (that module adds them).

## Assumptions

1. **Platforms:** Windows 10/11 x64 and Linux x64. This machine runs Ubuntu, so
   this module is built and tested on Linux. Windows-only behavior (DPAPI, `%APPDATA%`,
   the taskbar) is checked in `release-windows` on a GitHub Actions Windows runner
   (decision 3).
2. **The desktop app always runs settings mode,** with its data in Electron's
   `userData` folder: `%APPDATA%\pgconsole` on Windows, `~/.config/pgconsole` on
   Linux. That is the same folder the browser version uses by default.
3. **The browser version stays.** `node dist/server.mjs` still works for anyone who
   wants it. Running it against the desktop app's folder shows the same servers, but it
   can't read secrets saved by the desktop app (their key is OS-protected).
4. **Electron 45.8.2 and electron-builder 26.18.0** (latest on 2026-12-21), as dev
   dependencies. Electron was chosen in the capability map (decision 2). No native Node
   modules are involved, so nothing has to be rebuilt for Electron.
5. **App identity:** product name `pgconsole` (decision 6), app id
   `io.github.dhruv2911.pgconsole`, window icon made from the existing
   `public/favicon.svg`.
6. **No developer tools in the packaged app.** They're available only when running
   from source.

## Design

### Processes

```
Electron main ─── utilityProcess.fork(dist/server.mjs --desktop --data-dir <userData>)
  │                 │  MessagePort: main → backend  { init: dataKey, token }
  │                 │               backend → main  { ready: port }
  │                 └─ Express on 127.0.0.1:<random port>, settings mode
  │
  └─ BrowserWindow (sandboxed) ── app://pgconsole/
                                   main forwards each request to http://127.0.0.1:<port>,
                                   adding X-Pgconsole-Desktop-Token
```

- **Why a separate process:** queries, SQL parsing and result streaming run outside the
  main process, so menus and window handling never stall. If the backend crashes, the
  app can say so and restart it instead of vanishing.
- **Startup:**
  1. Take the single-instance lock; if another copy holds it, focus that one and exit.
  2. Resolve the data folder: `userData`, or `PGCONSOLE_DESKTOP_DATA_DIR` for tests.
  3. Load or create the data key (see Secrets).
  4. Make a random 32-byte token.
  5. Fork the backend with `--desktop --data-dir <dir>`, then send `init` with the key
     and token over the process's message port. Neither goes through argv or the
     environment, where other processes could read them.
  6. Wait for `ready` (port). After 20 s without it, show an error dialog that names
     the log file, and quit.
  7. Serve `app://pgconsole/` by forwarding each request to `http://127.0.0.1:<port>`
     with the token header (`protocol.handle` and `net.fetch`). `app` is registered
     before `ready` as a standard, secure scheme with fetch support. The page never sees
     the port or the token.
  8. Open the window at its saved size and position and load `app://pgconsole/`. Show
     it when the first paint is ready.

### Backend changes (`server/`)

- **`--desktop` flag:** settings mode with the given `--data-dir`. It is only valid when
  started by Electron (`process.parentPort` exists); otherwise exit 1. It waits up to
  10 s for `init`, then:
  - sets the secret cipher from the data key (the existing AES-256-GCM keyfile cipher,
    so `settings.json` keeps its format and `"cipher": "keyfile"`);
  - turns on the token gate;
  - listens on `127.0.0.1`, port 0 (the OS picks a free one);
  - posts `ready` with the actual port.
- **Token gate:** a middleware placed first. A request whose
  `X-Pgconsole-Desktop-Token` header doesn't match (constant-time compare) gets 403,
  for every path, including static files. Not active outside `--desktop`.
- **Port 0:** `--port 0` is honoured; today `0` falls back to 9876.
- **Logs:** main writes the backend's stdout and stderr to `<data>/logs/backend.log`.
  The previous run is kept as `backend.old.log`. The existing rule applies: no secret
  in any log line.

### Secrets: the key is wrapped by the OS

Today the settings key sits in `<data>/secret.key` in plain form (mode 0600). The
desktop app keeps the same key format but stores it wrapped by Electron `safeStorage`:
DPAPI on Windows, the keyring (libsecret / KWallet) on Linux.

| State at startup | What happens |
|---|---|
| `secret.key.os` exists and unwraps | Use it. If Electron says it should be re-encrypted, rewrap it. |
| Only `secret.key` exists and OS encryption is available | Wrap it into `secret.key.os`, then delete `secret.key`. Saved secrets stay readable. |
| Neither exists | Create a key; store it wrapped (or plain if OS encryption is unavailable). |
| `secret.key.os` can't be unwrapped (another machine or user) | Rename it to `secret.key.os.unreadable-<timestamp>` and create a new key. Saved secrets show "can't be read on this computer" (existing UI) and must be entered again. |
| OS encryption unavailable (Linux with no keyring: `basic_text` backend) | Use the plain `secret.key`, as the browser version does, and log a warning. |

- `safeStorage` is used only in the main process, through its async API. The sync API
  is deprecated in Electron 45.
- The key reaches the backend only over the message port.

### Window, menus and navigation

- **Window:** title "pgconsole", default 1280×800, minimum 960×600. Size, position
  and maximized state are saved to `<data>/window-state.json` and restored only if the
  saved position is on a connected display.
- **Menus** (accelerators avoid the editor's Ctrl+Enter, Ctrl+Space and Alt+Esc):

| Menu | Items |
|---|---|
| File | Settings… (Ctrl+,), Quit |
| Edit | Undo, Redo, Cut, Copy, Paste, Select All |
| View | Reload, Actual Size, Zoom In, Zoom Out, Toggle Full Screen; Toggle Developer Tools (from source only) |
| Help | Documentation (opens the docs site), Open Logs Folder, About pgconsole (version, Electron, Chromium, Node) |

- **Renderer security:**
  - Context isolation, sandbox and web security stay on; Node integration is off.
  - The preload exposes one function, `window.pgconsoleDesktop.onOpenSettings(cb)`, and
    nothing else.
- **Navigation:**
  - The window can only show pages from `app://pgconsole`.
  - `http(s)` links that leave it (docs, `target="_blank"`) open in the OS browser.
  - Every other scheme and every new window is refused.
- **Permissions:** only clipboard writes are allowed. Camera, notifications, location
  and the rest are refused.
- **Downloads** (CSV export) use Electron's native Save dialog.
- **Frontend:** `App.tsx` navigates to `/settings` when the preload's event fires. No
  other frontend change; the browser version is unaffected (`pgconsoleDesktop` is
  absent there).

### Lifecycle

- Closing the window quits the app (Windows and Linux convention).
- **Quit:** stop the backend (SIGTERM; force after 3 s), then exit. No process is left
  behind.
- **Backend exits unexpectedly:** a dialog says "pgconsole's backend stopped", with
  **Restart**, **Open Logs Folder** and **Quit**. Restart forks a new backend (new port
  and token), points `app://pgconsole` at it and reloads the window. The page's origin
  doesn't change, so editor tabs, layout and the AI chat choice (kept in localStorage)
  survive, as they do across launches.

## Tech Stack

The existing stack plus two dev dependencies: `electron` 45.8.2 and `electron-builder`
26.18.0. The main process and preload are TypeScript, bundled by the existing `esbuild`
to CommonJS (`.cjs`, since the package is `"type": "module"`). pnpm 10 must be allowed to
run Electron's install script (`pnpm.onlyBuiltDependencies`), which downloads the
Electron binary.

## Commands

```
pnpm build:desktop     # pnpm build + bundle desktop/ → dist/desktop/{main,preload}.cjs
pnpm desktop           # build:desktop, then electron .
pnpm desktop:pack      # build:desktop, then electron-builder --linux dir → release/linux-unpacked/
pnpm test --run        # all vitest suites (now including the desktop unit tests)
xvfb-run -a electron . # headless run for automated checks on Linux
```

Existing commands (`pnpm dev`, `pnpm dev:settings`, `pnpm build`, `pnpm test:api`) are
unchanged.

## Project Structure

```
desktop/
  main.ts            startup, single instance, lifecycle, crash dialog
  backend.ts         fork the backend, init/ready handshake, logs
  app-protocol.ts    app://pgconsole → the backend, with the token
  data-key.ts        load/create/wrap the settings key (safeStorage injected)
  window.ts          window creation, navigation and permission rules
  navigation.ts      where a URL may go: the app, the OS browser, or nowhere
  window-state.ts    save/restore bounds, clamp to displays
  menu.ts            native menus
  preload.ts         window.pgconsoleDesktop.onOpenSettings
server/lib/settings/
  desktop.ts         --desktop handshake (wait for init, post ready)
  token-gate.ts      X-Pgconsole-Desktop-Token middleware
scripts/build-desktop.mjs
electron-builder.yml
tests/desktop-*.test.ts
```

`package.json` gains `"main": "dist/desktop/main.cjs"` and the scripts above.

## Code Style

Same as the server: small modules, Electron injected so logic is testable without it.

```ts
// desktop/data-key.ts
export interface OsEncryption {
  available(): boolean   // false when Linux falls back to basic_text
  encrypt(plain: string): Promise<Buffer>
  decrypt(data: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>
}

export async function loadDataKey(dir: string, os: OsEncryption): Promise<DataKeyResult> {
  // returns the 32-byte key, where it came from, and any warning to log
}
```

## Testing Strategy

- **Unit (vitest, `tests/desktop-*.test.ts`), no Electron needed:**
  - Data key: every row of the Secrets table, with a fake `OsEncryption` and a temp
    folder.
  - Token gate: missing, wrong and right token, against a real Express app on an
    ephemeral port.
  - The `--desktop` handshake: a bad `init` (wrong key length, no token) and a timeout
    both exit.
  - Navigation decisions (in-app, external, refused) for a table of URLs.
  - Window state: saved bounds off-screen or corrupt fall back to the defaults.
- **End to end:** headless Chrome via Playwright's Electron support (`playwright-core`
  in the scratchpad, as in earlier modules; no new repo dependency) under `xvfb-run`.
  It checks:
  - the first run, adding the `pgc-test` server, and running a query;
  - the AI chat with a provider;
  - `curl` without the token gets 403;
  - a second launch focuses the first;
  - quit leaves no process;
  - killing the backend shows the dialog, and Restart recovers;
  - an external link calls the OS browser;
  - CSV export goes through the download handler.
- **Keyring:** one run on this machine's desktop session (GNOME keyring) shows
  `secret.key.os` and no `secret.key`. Under `xvfb-run` there's no keyring, so the
  fallback path runs there.
- **Packaged:** the same smoke checks against `release/linux-unpacked/pgconsole`.
- **Regression:** `pnpm build`, `pnpm test:api`, the full vitest suite, the strict type
  check (now including `desktop/`) and lint on touched files.

## Boundaries

- **Always:**
  - The backend listens on 127.0.0.1 only and requires the token.
  - The key and token travel only over the message port.
  - Renderer sandboxing stays on.
  - Run the suites and the strict check before each commit; commit with the noreply
    identity.
- **Ask first:**
  - New dependencies beyond the two above.
  - Changes to the `settings.json` format.
  - Showing windows on your screen (tests run under `xvfb-run`, except the one keyring
    check).
  - Anything that publishes builds.
- **Never:**
  - Turn on Node integration or turn off context isolation.
  - Pass secrets through argv or the environment.
  - Log the key, the token or any saved secret.
  - Expose the backend on a non-loopback address.

## Success Criteria

1. `pnpm desktop` opens a pgconsole window, not a browser. With an empty data folder it
   shows the first-run screen. A server can be added and queried, and the AI chat
   works, as in the browser version.
2. **Backend locked down:** it listens only on `127.0.0.1`, on a port that changes each
   launch. Requests without the launch's token, from `curl` or a browser, get 403.
3. **Secrets:**
   - With a keyring (and on Windows), the key exists only as `secret.key.os`, and a plain
     `secret.key` from an earlier run is migrated and removed.
   - Without a keyring, the app falls back to `secret.key` and logs a warning.
   - An unreadable wrapped key leads to "can't be read" secrets, not a crash.
4. **Single instance:** a second launch brings the existing window forward and exits.
5. **Persistence:** data lives in `userData`; window size, position and maximized state
   are restored on a visible display. Editor tabs survive a relaunch and a backend
   restart.
6. **Navigation:** external `http(s)` links open in the OS browser. The window can't
   navigate away from the app, and other schemes and new windows are refused.
7. **Menus:**
   - File → Settings (Ctrl+,) opens Settings without a reload.
   - Ctrl+Enter still runs the query.
   - Zoom, full screen and About work.
   - Developer tools are absent from the packaged app.
8. **Lifecycle:** quitting leaves no backend process and closes the port. A crashed
   backend shows the dialog, and Restart brings the app back.
9. **Logs:** backend logs go to `<data>/logs/backend.log` and contain no key, token or
   saved secret.
10. **Packaging:** `pnpm desktop:pack` produces a Linux app that meets criteria 1, 2
    and 8.
11. **No regressions:** TOML, demo and browser settings mode work as before. `pnpm build`,
    `pnpm test:api`, the full vitest suite, the strict type check and touched-file lint
    pass.

## Decisions (2026-12-21)

1. **Backend process:** a separate Electron utility process, as designed above. Like a
   native app's background threads (Navicat's internals aren't published), query work
   stays off the process that runs the window, and a crash can be recovered from.
2. **Linux without a keyring:** fall back to the plain `secret.key` and log a warning.
3. **Windows testing:** no Windows PC; `release-windows` tests on a GitHub Actions
   Windows runner.
4. **Developer tools:** hidden in the packaged app; available only from source.
5. **Window origin** (added during Task 6): the window loads `app://pgconsole`, not
   `http://127.0.0.1:<port>`, following Beekeeper Studio, which serves its window from
   an `app://` scheme. localStorage belongs to an origin, and the origin includes the
   port. With a new random port each launch, editor tabs, layout and the AI chat choice
   were lost on every launch (checked: a saved tab was gone after relaunch). The fixed
   origin keeps them, and the port and token no longer reach the page.
