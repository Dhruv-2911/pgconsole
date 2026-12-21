# Tasks: desktop-shell

Spec: [SPEC-desktop-shell.md](../SPEC-desktop-shell.md) · Plan: [plan.md](plan.md)

Focused tests: `pnpm test --run <file>`. "Standard checks" means:

1. `npx tsc -b` (covers `src/`, and `desktop/` from Task 2 on).
2. The strict server type check over touched server files and tests (same command as in
   `done/ai-provider-settings-todo.md`, plus the new files), with no errors in touched
   files.
3. `pnpm exec eslint <touched files>`, clean.

End-to-end checks run from the scratchpad with `playwright-core`'s `_electron.launch`
under `xvfb-run`, using a temporary data folder (`PGCONSOLE_DESKTOP_DATA_DIR`) and the
`pgc-test` container. Nothing is shown on your screen. Tests use fake keys and the
throwaway `pgc-test` passwords only.

---

## Task 1: Backend desktop mode

**Description:**
- **`server/lib/settings/startup.ts`:**
  - `--desktop` is accepted only with `--data-dir`. It's an error with `--config` or
    `--demo`, and without a parent port (not started by Electron).
  - `--port 0` is honoured; today `0` falls back to 9876.
- **`server/lib/settings/desktop.ts`:**
  - `waitForInit(port, timeoutMs)` takes a typed message port and resolves with
    `{ dataKey, token }`. The key must decode to 32 bytes and the token must be at
    least 32 characters; anything else, or 10 s with no message, rejects.
  - `postReady(port, listeningPort)`.
- **`server/lib/settings/token-gate.ts`:** a middleware comparing the
  `X-Pgconsole-Desktop-Token` header with `crypto.timingSafeEqual`, returning 403 on a
  mismatch. It applies to every path.
- **`server/index.ts`:** in `--desktop` mode:
  1. wait for init;
  2. `setSecretCipher(createKeyfileCipher(key))`;
  3. mount the token gate first;
  4. listen on `127.0.0.1:0`;
  5. post `ready` with the real port.

  Other modes are unchanged.

**Acceptance criteria:**
- [x] Unit tests: flag combinations, port 0, a valid init, a short key, a missing token and the timeout
  - Port 0 needed no change: argv values are strings, so `'0'` was already used as given. Desktop mode always listens on port 0 and reports the real port.
- [x] The token gate against a real Express app on an ephemeral port: no header, a wrong token and a same-length wrong token get 403; the right token passes; static files are gated too
- [x] The token and key are never logged; existing startup tests and `pnpm test:api` still pass

**Verification:** `pnpm test --run tests/desktop-backend.test.ts`; `pnpm test --run tests/settings-startup.test.ts`; standard checks; `pnpm build`; `pnpm test:api`

**Dependencies:** None

**Files:** `server/lib/settings/startup.ts`, `server/lib/settings/desktop.ts`, `server/lib/settings/token-gate.ts`, `server/index.ts`, `tests/desktop-backend.test.ts`

**Scope:** M

---

## Task 2: First window

**Description:**
- **Dependencies:** `electron` 45.8.2 and `electron-builder` 26.18.0 as dev
  dependencies, plus `pnpm.onlyBuiltDependencies: ["electron"]` so its binary
  downloads.
- **Build:** `scripts/build-desktop.mjs` (esbuild, CommonJS, `electron` external) builds
  `dist/desktop/main.cjs`. `tsconfig.desktop.json` is referenced from `tsconfig.json`.
- **`package.json`:** `"main": "dist/desktop/main.cjs"` and the scripts `build:desktop`
  and `desktop`.
- **`desktop/main.ts`:**
  1. Resolve the data folder: `PGCONSOLE_DESKTOP_DATA_DIR`, or `app.getPath('userData')`.
  2. Load the key: plain `secret.key` for now; Task 3 adds OS wrapping.
  3. Make the token and start the backend.
  4. Add the token header to requests for the backend's origin.
  5. Open the window, sandboxed with context isolation, and show it when ready.
  6. Closing the window kills the backend and quits; Task 6 makes this graceful.
- **`desktop/backend.ts`:**
  - `utilityProcess.fork(dist/server.mjs, ['--desktop', '--data-dir', dir], { stdio: 'pipe' })`;
  - send `init`, wait up to 20 s for `ready`;
  - stream stdout and stderr to `<data>/logs/backend.log`, keeping the previous run as
    `backend.old.log`.
- **Sandbox:** first, settle open question 1 (the AppArmor profile, or `--no-sandbox`
  for test runs only).

**Acceptance criteria:**
- [x] Under `xvfb-run`, `pnpm desktop` with an empty data folder shows the first-run screen in an Electron window; the `pgc-test` server can be added, its databases appear, and a query runs
- [x] The backend listens only on `127.0.0.1` at a port that differs between launches; `curl` without the token gets 403; the app's own requests work
- [x] Closing the window leaves no backend process; `backend.log` exists and contains no token, key or password

**Verification:** standard checks; `pnpm build:desktop`; the `xvfb-run` Playwright flow; `ss -ltnp` and `ps` checks after quit

**Dependencies:** Task 1

**Files:** `package.json` (+ lockfile), `scripts/build-desktop.mjs`, `tsconfig.desktop.json`, `tsconfig.json`, `desktop/main.ts`, `desktop/backend.ts`, `desktop/data-key.ts`

**Scope:** L (the dependency and build scaffolding is mechanical; splitting it would
mean writing a throwaway window)

---

## Checkpoint A: First window
- [x] All Checkpoint A items in `plan.md`

---

## Task 3: OS-protected settings key

**Description:**
- **`desktop/data-key.ts`:** `loadDataKey(dir, os)` with an injected `OsEncryption`
  (`available()`, async `encrypt`, async `decrypt` → `{ result, shouldReEncrypt }`).
  It handles every row of the spec's Secrets table:
  - use `secret.key.os`, rewrapping it when asked;
  - migrate a plain `secret.key`, then delete it;
  - create a new key;
  - move an unreadable `secret.key.os` aside as `.unreadable-<timestamp>` and create a
    new key;
  - without OS encryption, use the plain key and return a warning.

  Files are written with mode 0600, and the key file is written before the plain one is
  removed.
- **`desktop/main.ts`:** the `safeStorage` adapter. `available()` is true on Windows,
  and on Linux when encryption is available and the backend isn't `basic_text` or
  `unknown`. The warning goes to `backend.log`.

**Acceptance criteria:**
- [x] Unit tests for every table row with a fake `OsEncryption` and a temp folder; a secret saved before migration is still readable after it
- [x] Under `xvfb-run` (no keyring): the plain key and one warning line in the log
- [x] With this desktop session's keyring: only `secret.key.os` exists afterwards, and the `pgc-test` password saved earlier still works

**Verification:** `pnpm test --run tests/desktop-data-key.test.ts`; standard checks; both runs above

**Dependencies:** Task 2

**Files:** `desktop/data-key.ts`, `desktop/main.ts`, `tests/desktop-data-key.test.ts`

**Scope:** M

---

## Task 4: Window rules

**Description:**
- **`desktop/window-state.ts`:** load and save `<data>/window-state.json` (bounds,
  maximized). Fall back to 1280×800 centered when the file is missing or corrupt, or the
  saved bounds aren't on a connected display. Minimum size 960×600.
- **`desktop/window.ts`:**
  - `navigationDecision(url, appOrigin)` returns `'app' | 'external' | 'deny'`, wired to
    `will-navigate` and `setWindowOpenHandler`. External `http(s)` links go to
    `shell.openExternal`, and new windows are always refused.
  - A permission handler that allows only clipboard writes.
  - Downloads keep Electron's native Save dialog.
- **`desktop/main.ts`:** `app.requestSingleInstanceLock()`. A second launch restores and
  focuses the existing window, then exits.

**Acceptance criteria:**
- [x] Unit tests: the navigation table (app paths, external http/https, `file:`, `javascript:`, other hosts and ports) and window-state fallbacks
- [x] End to end: a second launch exits and the first window gets focus; size and position survive a restart; a docs link calls `shell.openExternal` (stubbed in the test); `window.open` and other schemes are refused
- [x] CSV export reaches Electron's download handler; copy to clipboard works

**Verification:** `pnpm test --run tests/desktop-window.test.ts`; standard checks; `xvfb-run` flow

**Dependencies:** Task 2

**Files:** `desktop/window-state.ts`, `desktop/window.ts`, `desktop/main.ts`, `tests/desktop-window.test.ts`

**Scope:** M

---

## Task 5: Menus and the Settings shortcut

**Description:**
- **`desktop/menu.ts`:** the spec's menu table.
  - File: Settings… (Ctrl+,), Quit.
  - Edit: the standard roles.
  - View: Reload, Actual Size, Zoom In, Zoom Out, Toggle Full Screen, and Toggle
    Developer Tools only when `!app.isPackaged`.
  - Help: Documentation (external), Open Logs Folder, About pgconsole (versions dialog).
  - No accelerator on Ctrl+Enter, Ctrl+Space or Alt+Esc.
- **`desktop/preload.ts`:** `contextBridge` exposes
  `window.pgconsoleDesktop.onOpenSettings(cb)`, backed by one IPC channel. It's built to
  `dist/desktop/preload.cjs`.
- **Frontend:** a small hook in `src/App.tsx` (types in `src/lib/desktop.ts`) navigates
  to `/settings` when the event fires. It does nothing in the browser.

**Acceptance criteria:**
- [x] Ctrl+, and File → Settings open Settings without a page reload; Ctrl+Enter still runs the query in the editor
- [x] Zoom and full screen work; About shows the pgconsole, Electron, Chromium and Node versions; Open Logs Folder opens `<data>/logs` (stubbed `shell.openPath` in the test)
- [x] The browser version is unchanged; `window.pgconsoleDesktop` has only `onOpenSettings`

**Verification:** standard checks; `xvfb-run` flow; the browser build loads as before

**Dependencies:** Task 4

**Files:** `desktop/menu.ts`, `desktop/preload.ts`, `desktop/main.ts`, `scripts/build-desktop.mjs`, `src/App.tsx`, `src/lib/desktop.ts`

**Scope:** M

---

## Task 6: Fixed window origin and backend lifecycle

**Description:**
- **Window origin** (spec decision 5): register `app` as a standard, secure scheme with
  fetch support, and serve `app://pgconsole/` by forwarding each request to the current
  backend with the token header. The window loads `app://pgconsole/`; the
  `session.webRequest` header injection goes. The navigation rule compares scheme and
  host.
- **Quit:** send SIGTERM to the backend, kill it after 3 s, then exit.
- **Crash:** when the backend exits unexpectedly, show a dialog: "pgconsole's backend
  stopped", with **Restart**, **Open Logs Folder** and **Quit**. Restart forks a new
  backend with a new port and token, moves the header rule to the new origin, and
  reloads the window.
- **Startup failure:** no `ready` within 20 s shows an error naming the log file, then
  quits.

**Acceptance criteria:**
- [x] Editor tabs survive a relaunch; queries (including streaming and Cancel), Settings and the AI chat work through `app://pgconsole`; the page can't learn the port or token (AI chat calls are ordinary RPCs, like Settings; checked end to end with a provider at Checkpoint B)
- [x] Quit from the menu or the window leaves no backend process, and the port is closed within 3 s
- [x] Killing the backend shows the dialog (stubbed `dialog.showMessageBox` in the test); Restart brings the app back on a new port, with editor tabs kept and the old token refused
- [x] A backend that never sends `ready` (a broken data folder) gives the error dialog and exits

**Verification:** standard checks; `xvfb-run` flow with `ps` and `ss` checks

**Dependencies:** Task 2

**Files:** `desktop/app-protocol.ts`, `desktop/navigation.ts`, `desktop/window.ts`, `desktop/backend.ts`, `desktop/main.ts`, tests

**Scope:** M

---

## Checkpoint B: Desktop behavior
- [x] All Checkpoint B items in `plan.md`
- [ ] **Human review before Checkpoint C**

---

## Task 7: Unpacked Linux package

**Description:**
- **`electron-builder.yml`:**
  - app id `io.github.dhruv2911.pgconsole`, product name `pgconsole`;
  - Linux `dir` target;
  - files: `dist/**` and the server's runtime packages;
  - asar on.
- **Icon:** `build/icon.png` (512×512), rendered from `public/favicon.svg` with headless
  Chrome; no new tool.
- **`pnpm desktop:pack`** builds the desktop app, then runs
  `electron-builder --linux dir`.
- **`.claude/CLAUDE.md`:** `desktop/` in Project Structure and the desktop commands in
  Development.

**Acceptance criteria:**
- [x] `release/linux-unpacked/pgconsole` starts under `xvfb-run` and passes spec criteria 1, 2 and 8
- [x] Its View menu has no Toggle Developer Tools; its size is recorded for `release-windows`
- [x] `release/` is git-ignored; nothing built is committed

**Verification:** `pnpm desktop:pack`; the packaged `xvfb-run` flow; standard checks

**Dependencies:** Tasks 1–6

**Files:** `electron-builder.yml`, `build/icon.png`, `package.json`, `.gitignore`, `.claude/CLAUDE.md`

**Scope:** M

---

## Checkpoint C: Complete
- [ ] All Checkpoint C items in `plan.md`
