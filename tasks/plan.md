# Implementation Plan: desktop-shell

Active module: `desktop-shell` ([SPEC-desktop-shell.md](../SPEC-desktop-shell.md),
approved 2026-12-21). Index: [CAPABILITY-MAP.md](../CAPABILITY-MAP.md). Previous module:
[done/ai-provider-settings-plan.md](done/ai-provider-settings-plan.md).
Detailed tasks: [todo.md](todo.md). Archive both files to `tasks/done/` when the module is done.

Status: **Approved 2026-12-21** (open question 1: the AppArmor profile). One commit per task on `feat/desktop-settings`; push
at Checkpoint C.

## Overview

1. **Backend first:** teach `dist/server.mjs` the `--desktop` handshake and the token
   gate. These are testable without Electron.
2. **Spike:** add Electron and get the first real window: the backend in a utility
   process, the token on every request, the app loading. This is the riskiest step, so
   it comes early.
3. **Desktop behavior, one slice at a time:**
   - the OS-protected key;
   - window rules (single instance, saved size, navigation, permissions);
   - menus with the Settings shortcut;
   - backend lifecycle (clean quit, crash dialog).
4. **Packaging:** an unpacked Linux build.

Every task leaves the browser version, TOML mode and demo mode unchanged.

## Architecture Decisions

- **The desktop code is plain modules with Electron injected.** `data-key.ts`,
  navigation rules and window-state logic take interfaces, so vitest covers them without
  launching Electron. Only `main.ts`, `backend.ts`, `menu.ts` and `preload.ts` touch
  Electron directly; those are covered end to end.
- **The server never imports Electron.** `server/lib/settings/desktop.ts` types the
  message port it needs (`on('message')`, `postMessage`) itself and takes the port as a
  parameter, so tests pass a fake.
- **The data key keeps today's format:** the same 32-byte key and AES-256-GCM
  `keyfile` cipher. Only where the key is stored changes (`secret.key.os` wrapped by
  `safeStorage`), so `settings.json` and its `"cipher"` field are untouched.
- **Type checking:** a new `tsconfig.desktop.json`, referenced from `tsconfig.json`,
  brings `desktop/` into `tsc -b`, and so into `pnpm build` and CI. The two new server
  files and the tests join the strict check script.
- **Build:** `scripts/build-desktop.mjs` bundles `desktop/main.ts` and
  `desktop/preload.ts` with the existing esbuild to `dist/desktop/*.cjs`, with
  `electron` external.
- **Dependencies:** `electron` 45.8.2 and `electron-builder` 26.18.0 as dev dependencies,
  as approved in the spec. pnpm 10 must be told to run Electron's install script
  (`pnpm.onlyBuiltDependencies`).
- **End-to-end checks:** throwaway Playwright scripts in the scratchpad
  (`playwright-core`, `_electron.launch`) under `xvfb-run`, as in earlier modules. No
  window appears on your screen.

## Task List

### Phase 1: Backend and the first window
- [x] Task 1: Backend desktop mode: `--desktop` flag, init/ready handshake, token gate, port 0
  - 2026-12-21: `tests/desktop-backend.test.ts` (19 tests) failed first, then passed. The built server was then forked from a scratch script with a stand-in `process.parentPort` over Node IPC:
    - **Handshake:** it posts `ready` with its port. A bad or missing `init` exits 1 (after 10 s for a missing one). `--desktop` outside Electron exits 1.
    - **Token gate:** `/api/setting` and `/` get 403 without the token and work with it.
    - **Secrets:** a saved password decrypts with the key the app sent; `settings.json` keeps `"cipher": "keyfile"`, and no `secret.key` is created.
    - **Output and shutdown:** the output holds no token, key or password. SIGTERM exits 0.
    - **Regression:** full suite 31 files / 746 tests, `pnpm build` and `pnpm test:api` pass. Strict check and lint are clean.
- [x] Task 2: First window: Electron runs the backend in a utility process and shows the app, with the token on every request
  - 2026-12-21, Playwright `_electron` under `xvfb-run` with a temp data folder and `pgc-test`:
    - **First run:** the window is titled "pgconsole" and shows "No servers yet". The server was added from that screen ("3 databases found"), and a query on `app_one` returned the 3 rows.
    - **Network:** the only listener is `127.0.0.1:<port>`, and the port differs between launches. Requests without the token get 403 for both `/api/setting` and `/`.
    - **Close and restart:** after closing, no backend process is left and the port is closed. The second launch still has the server.
    - **Logs:** `backend.log` (20 lines) contains no password, key or token header.
    - **Checks:** `tsc -b` now covers `desktop/` (shown with a planted error); `pnpm build:desktop` and lint pass.
  - **Sandbox finding:** the utility-process spike worked first time. Electron runs with its sandbox inside this session (the renderer has seccomp mode 2 and its own user and PID namespaces), because processes started from VS Code inherit its `vscode` AppArmor profile, which allows user namespaces. Started outside VS Code (via `systemd-run --user`), Electron aborts: "SUID sandbox helper … not configured correctly". So the AppArmor profile (decision 1) is needed to run the app normally on this machine. The profile is ready for the user to install; it parses with `apparmor_parser -Q -K -T`.

### Checkpoint A: First window
- [x] Under `xvfb-run`, `pnpm desktop` shows the first-run screen; the `pgc-test` server can be added and queried
- [x] `curl` without the token gets 403; closing the window leaves no backend process
- [x] Full vitest suite, `npx tsc -b`, strict check, touched-file lint, `pnpm build` and `pnpm test:api` pass. Vitest (746) and `test:api` ran after Task 1; Task 2 changed no server or test code. `pnpm build` ran inside `pnpm build:desktop`.

### Phase 2: Desktop behavior
- [x] Task 3: OS-protected settings key: wrap, migrate, rewrap, unreadable, no-keyring fallback
  - 2026-12-21: `tests/desktop-data-key.test.ts` (11 tests) failed first, then passed. They cover:
    - every row of the spec's table;
    - an interrupted migration;
    - a different plain key, which is left alone;
    - a corrupt plain key, which is refused, not replaced.
  - End to end under `xvfb-run`, one data folder:
    - **No keyring** (`--password-store=basic`, backend `basic_text`): `secret.key` only, with one `[desktop]` warning at the top of `backend.log`. The `pgc-test` server was saved here.
    - **Session keyring** (`gnome_libsecret`): migrated to `secret.key.os` alone. The password saved before migration still connects (query returned 3 rows), and `settings.json` keeps `"cipher": "keyfile"`.
    - **Undecryptable wrapped key:** it was moved to `secret.key.os.unreadable-<time>` with a logged warning, and the server's Edit dialog says "The saved password can't be read on this computer. Enter it again."
    - **Keyring side effect:** one "pgconsole Safe Storage" item now exists in the user's login keyring. Electron creates it, and the real app uses the same one.
  - **Two details beyond the spec text:**
    1. `available()` is async, because Electron 45 deprecates the sync `isEncryptionAvailable()` in favour of `isAsyncEncryptionAvailable()`.
    2. If `secret.key.os` exists but the keyring is unavailable (for example, not started), the app refuses to start with a message to start or unlock the keyring, and leaves the key untouched. Falling back to a fresh plain key would hide every saved secret and mix two keys. This is unit-tested; a native error box can't be driven under Playwright.
- [x] Task 4: Window rules: single instance, saved size and position, navigation, permissions, downloads
  - 2026-12-21: `tests/desktop-window.test.ts` (24 tests) failed first, then passed. The navigation rule lives in Electron-free `desktop/navigation.ts` so vitest can load it; `desktop/window.ts` wires it.
  - End to end under `xvfb-run` (1920×1080):
    - **Single instance:** a second launch on the same data folder exited 0 after 0.5 s, the first app got `second-instance`, and there was still one window. Under Xvfb, without a window manager, focus itself can't be observed.
    - **Links:** a `target="_blank"` docs link and `location.href` to another site both went to `shell.openExternal` (stubbed), and the window stayed on the app and kept answering. `window.open('file:…')` and `javascript:` opened nothing.
    - **Permissions:** `Notification.requestPermission()` returned `denied` and geolocation was refused.
    - **Clipboard:** "Copy as Markdown table" put the table on the clipboard.
    - **CSV export:** it reached Electron's download handler and the file was written (`name,country` / `Asha,IN`).
    - **Window state:** bounds set to 120,90 1100×700 were saved to `window-state.json` and restored on the next launch. Maximized state is unit-tested only; Xvfb has no window manager to maximize.
- [x] Task 5: Menus, the Settings shortcut (preload + frontend listener), About, logs folder
  - 2026-12-21: `tests/desktop-menu.test.ts` (7 tests) failed first, then passed. The template is built by Electron-free `menuTemplate()` in `desktop/menu.ts`, so vitest can load it; `main.ts` installs it.
  - End to end under `xvfb-run`:
    - **Page bridge:** `window.pgconsoleDesktop` has only `onOpenSettings`; `require` and `process` are undefined in the page. The bundled `preload.cjs` is 547 bytes.
    - **Settings:** Ctrl+, from inside the editor and File → Settings… both went `/` → `/settings` with no reload (a page marker survived).
    - **Editor keys:** Ctrl+Enter still ran the query (3 rows), and Ctrl+Z undid one editor step, not two.
    - **Zoom and full screen:** menu Zoom In / Zoom Out / Actual Size gave 0.5 / −0.5 / 0; keys Ctrl+=, Ctrl+Plus, Ctrl+- and Ctrl+0 worked; Toggle Full Screen and F11 switched on and off.
    - **Help:** About (`dialog.showMessageBox` stubbed, attached to the window) said "pgconsole 1.3.0" with "Electron 45.8.2 / Chromium 156.0.8078.159 / Node 24.24.0", matching `process.versions`. Open Logs Folder → `<data>/logs`; Documentation → `https://docs.pgconsole.com`. Toggle Developer Tools is in View when running from source.
  - Shortcuts must be sent with `webContents.sendInputEvent`. Playwright's keyboard goes through DevTools, which skips menu accelerators.
  - Zoom In's own shortcut is Ctrl+Plus, which is Ctrl+Shift+= on a US keyboard. A hidden second Zoom In item adds Ctrl+= as browsers do; it doesn't show in the menu.
  - **Browser build** (Chrome headless, settings mode): `window.pgconsoleDesktop` is undefined, Ctrl+, does nothing, the header's Settings button still works, and there are no page errors.
  - Full vitest 34 files / 788 tests, `tsc -b`, strict check and eslint on the changed files pass.
- [x] Task 6: Fixed window origin (`app://pgconsole`, spec decision 5), then the backend lifecycle: clean quit, crash dialog with Restart
  - 2026-12-21: `tests/desktop-app-protocol.test.ts` (7 tests) and the new `app://` navigation cases failed first, then passed.
  - **Found on the way:** `net.fetch` refuses the `Sec-Fetch-*` headers on the page's `crossorigin` script and style requests (`ERR_INVALID_ARGUMENT`), and an `Origin` header makes the request cross-origin (`ERR_FAILED`). The forwarder drops both; a unit test covers it.
  - End to end under `xvfb-run`:
    - **Origin:** the window is at `app://pgconsole/`. Adding a server, queries, Settings, the clipboard and CSV export work through it.
    - **Streaming:** a long query showed its PID while running, and Cancel stopped it (`pg_stat_activity` then had no `pg_sleep`).
    - **Port and token:** every page request goes to `app://pgconsole` except Google Fonts (below), and the page's HTML never contains the port. The backend refuses requests without the token (403), and the page can't fetch another `app://` host.
    - **Relaunch:** a saved editor tab came back after a relaunch.
    - **Quit:** File → Quit exited at once, leaving no backend process and no listener on the port.
    - **Crash:** `kill -9` on the backend showed "pgconsole's backend stopped" over the window. Open Logs Folder opened `<data>/logs` and showed the dialog again; Restart gave a new pid and port. The old port refuses connections, and the new one refuses requests without the right token (403). The window reloaded on the same origin with the editor tab kept, and queries work. The crashed run's log is kept as `backend.old.log`.
    - **Frozen backend:** with the backend stopped by `SIGSTOP`, closing the window exited the app after 2.1 s, with the backend gone and the port closed. Chromium kills a child that ignores SIGTERM after 2 s (Linux and macOS); on Windows `kill()` ends it at once. The 3 s timer stays as a fallback against a hang.
    - **Startup failures,** through a test wrapper that prints the error box:
      - a `secret.key` that isn't 32 bytes → "secret.key doesn't hold a 32-byte key";
      - `settings.json` as a folder → "The backend exited during startup (code 1)", naming the log, which says `EISDIR`;
      - a backend whose `ready` is dropped → "The backend didn't start within 20 s" after 20.3 s, naming the log.

      Each exited with no process left. Only the backend errors point to the log.
  - Task 4 and Task 5 end-to-end checks rerun on `app://pgconsole`: all as before.
  - **Pre-existing, not changed:** `index.html` loads three Google Fonts stylesheets from fonts.googleapis.com, so the app contacts Google at each launch and falls back to system fonts offline. The browser version does the same.
  - Full vitest 35 files / 795 tests, `tsc -b`, strict check and eslint on `desktop/` and the desktop tests pass.

### Checkpoint B: Desktop behavior
- [x] Spec criteria 1–9 pass end to end on the run from source, with screenshots
  - 2026-12-21, on the Task 6 build, under `xvfb-run`:
    - **1:** one window, titled pgconsole, at `app://pgconsole/`, showing the first-run screen. A server was added and queried (3 rows). The AI chat used an OpenAI-compatible provider: a local stand-in endpoint with a fake key, so nothing left the machine. Its model list came from the endpoint, the chat answered with SQL, and the SQL ran. Screenshots: first run, AI provider dialog, Settings, query, chat.
    - **2:** the backend listens only on `127.0.0.1`. `/`, `/index.html`, `/api/setting` and an RPC all return 403 without the token, and the port changed on relaunch.
    - **3:** rerun of the Task 3 check. Without a keyring: `secret.key` plus the warning. With GNOME Keyring: migrated to `secret.key.os` only, and the old password still works. An unreadable wrapped key is moved aside and the server dialog asks for the password again.
    - **4–8:** Task 4, 5 and 6 checks, rerun on `app://pgconsole`. The packaged-app part of 7 (no developer tools) is unit-tested here and checked on the package in Task 7.
    - **9:** `backend.log` and `backend.old.log` contain no data key, saved password, API key or token-shaped string, and `settings.json` keeps both secrets encrypted.
- [x] Full checks as in Checkpoint A
  - Vitest 35 files / 795 tests, `pnpm build` (via `build:desktop`), `pnpm test:api`, `tsc -b`, strict check, and eslint on the touched files all pass.

### Phase 3: Packaging
- [x] Task 7: Unpacked Linux package (`pnpm desktop:pack`), app icon, `CLAUDE.md` update
  - 2026-12-21: `pnpm desktop:pack` builds `release/linux-unpacked/` in about 22 s. electron-builder downloaded the Electron 45.8.2 zip once, the same public file `pnpm install` fetches. The pnpm layout needed no change.
  - **Package contents:** `app.asar` holds `dist/` (without its source maps) and the production dependencies, including all six packages the server loads at runtime (`pg`, `postgres`, `express`, `@libpg-query/parser`, the two PGlite packages). The backend loads `server.mjs`, those packages and the parser's `.wasm` from inside `app.asar`; the fallback bundle wasn't needed.
  - **Updater file off:** `publish: null`, because electron-builder otherwise writes an `app-update.yml` pointing at the upstream `pgplex/pgconsole` (from `package.json`'s `repository`). Auto-update is a later module.
  - **Icon:** `build/icon.png`, 512×512 with a transparent background, rendered from `public/favicon.svg` with headless Chrome (14 KB).
  - **Packaged run under `xvfb-run`:**
    - `app.isPackaged`, app path inside `app.asar`, window at `app://pgconsole/`.
    - View menu: Reload, Actual Size, Zoom In, Zoom Out, Toggle Full Screen; no developer tools, and Ctrl+Shift+I opens nothing.
    - Criterion 1: first run, server added, query (3 rows), AI chat via the local stand-in endpoint.
    - Criterion 2: listens on `127.0.0.1` only, 403 without the token, a new port on relaunch.
    - Criterion 8: `kill -9` on the backend → dialog → Restart on a new pid and port, and queries work again. File → Quit exited in 0.3 s with the backend gone and the port closed; no process was left after close.
    - Logs hold no key, password, API key or token-shaped string.
  - **Outside VS Code:** started with `systemd-run --user`, every process runs under the `pgconsole-dev` AppArmor profile and the renderer is sandboxed (seccomp 2). The same holds for the development Electron.
  - **Size, for `release-windows`:** 455 MB unpacked. Electron is 275 MB, `app.asar` 156 MB (337 packages, about 3,600 dependency source maps), and `app.asar.unpacked` 24 MB of Tailwind and lightningcss native binaries. Most of the dependencies are frontend packages already bundled into `dist/client`, so trimming them is the main saving.
  - Vitest 35 files / 795 tests, `tsc -b`, strict check and `pnpm test:api` pass.

### Checkpoint C: Complete
- [x] **Human review before Checkpoint C**
  - 2026-12-21: the user reviewed the Checkpoint B report, installed the AppArmor profile, and chose to keep `~/.config/pgconsole` as the data folder (decision 3).
- [x] All 11 spec success criteria checked, with evidence
  - 1–9: Checkpoint B, on the run from source. 1, 2, 7 (no developer tools), 8 and 9 again on the package (Task 7).
  - 10: `pnpm desktop:pack` → `release/linux-unpacked/pgconsole` meets 1, 2 and 8 (Task 7), and starts outside VS Code under the AppArmor profile with the renderer sandboxed.
  - 11: TOML mode through `pnpm test:api`. Demo mode in Chrome: banner, a query, and Settings showing "managed by pgconsole.toml". Browser settings mode in Chrome: first run, a server added and queried, Ctrl+, does nothing, `window.pgconsoleDesktop` undefined. No page errors in either. Vitest 35 files / 795 tests, `pnpm build`, `tsc -b`, the strict check, and eslint on all 21 files this module touched pass.
- [x] Full checks; `CAPABILITY-MAP.md` updated; push to `origin/feat/desktop-settings`
  - Full checks pass and the map is updated. Pushed 2026-12-21 at the user's request.

## Parallelization

Done in order in one session. Task 1 can't usefully overlap Task 2, since the spike
needs the handshake. Tasks 3–6 all edit `desktop/main.ts`, so they run in sequence.

## Risks and Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| The utility process can't load the ESM bundle or find its external packages (`pg`, `postgres`, `express`, `@libpg-query/parser`, PGlite), from `dist/` or later from `app.asar` | High | Task 2 proves the run from source first; Task 7 proves the packaged path. Fallback: a desktop-only server bundle with those packages bundled in, and the parser's `.wasm` copied next to it. |
| **Ubuntu 24.04 blocks Chromium's sandbox** for programs without an AppArmor rule (`apparmor_restrict_unprivileged_userns = 1` here). VS Code, Chrome and Slack have one; a development Electron doesn't. | High | See open question 1. The app itself never disables the sandbox. |
| electron-builder and pnpm's symlinked `node_modules` | Medium | Checked first in Task 7. Fallback: package from a staging folder holding only the server's runtime packages. I'll ask before changing the repo's pnpm layout. |
| `safeStorage` can't reach the keyring under `xvfb-run` | Low | Expected: that run exercises the fallback. The keyring path runs once under `xvfb-run` with this desktop session's D-Bus, so no window shows on your screen. If that doesn't reach the keyring, I'll ask before running on your display. |
| Electron's binary download (~100 MB) is blocked or slow | Low | One-time download during `pnpm install`; nothing else leaves the machine. |
| The package size is large, because electron-builder packs every runtime dependency, including frontend-only ones | Low | Measured in Task 7 and left for `release-windows` to trim. The app's behavior is unaffected. |

## Decisions (2026-12-21)

1. **Electron's sandbox on this Ubuntu 24.04 machine: option A,** an AppArmor profile
   for this repo's Electron binary and the packaged build, installed by the user with
   `sudo`. Tests run with the sandbox on.
2. **Window origin (found before Task 6):** the window loads `app://pgconsole`, and the
   main process forwards each request to the backend with the token (spec decision 5,
   following Beekeeper Studio). With the backend's random port as the origin,
   localStorage, and with it the editor tabs, was lost on every launch. This replaces
   the `session.webRequest` header injection from Task 2, and the navigation rule now
   compares scheme and host, since Node's `URL` gives `app://` URLs a `"null"` origin.
3. **Data folder (2026-12-21, after Checkpoint B):** the desktop app keeps the default
   `~/.config/pgconsole`. That folder held an unrelated app's Chromium profile and a
   `pgconsole.db` from 29 July 2026. The user didn't need them, so the folder was moved
   to the trash, not deleted.

## Open Questions (resolved)

1. **Electron's sandbox on this Ubuntu 24.04 machine.** Chromium needs an AppArmor rule to
   use its sandbox here, and the development copy of Electron in `node_modules` doesn't
   have one. Two ways to run it for development and tests:
   - **A (recommended):** you run one `sudo` command that adds an AppArmor profile
     allowing exactly this repo's Electron binary and the packaged build, the same kind
     of profile VS Code has in `/etc/apparmor.d/code`. Tests then run with the sandbox
     on, like the real app. I'd show you the exact file before you run it.
   - **B:** test runs only pass `--no-sandbox` on the command line. The app code never
     does, and installed builds keep the sandbox (`release-linux` ships the profile).
     Tests would then run without the OS sandbox.
