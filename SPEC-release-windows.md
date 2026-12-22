# Spec: release-windows

Module of [CAPABILITY-MAP.md](CAPABILITY-MAP.md). Depends on `desktop-shell` (implemented,
pushed). Status: **Approved 2026-12-21.**

## Objective

Windows users download one installer from the fork's GitHub Releases and install
pgconsole like any Windows program: Start-menu and desktop shortcuts, an uninstaller in
Settings → Apps, and the same desktop app as on Linux. A release comes from pushing a
version tag. Nobody needs a Windows PC: a GitHub Actions Windows runner builds the
installer, installs it, and tests the installed app before any release exists.

### User stories

1. I open the fork's Releases page and download `pgconsole-Setup-<version>.exe`.
2. Windows SmartScreen warns about an unknown publisher, because the installer is
   unsigned (map decision 5). The release notes say how to continue: **More info → Run
   anyway**.
3. The installer installs for me alone by default, so there's no admin prompt. It lets me
   change the folder, adds shortcuts, and opens pgconsole at the end.
4. pgconsole works as on Linux: first-run screen, add a server, query, AI chat. Saved
   passwords and API keys are protected by Windows (DPAPI).
5. Uninstalling removes the program but keeps my servers and settings in
   `%APPDATA%\pgconsole`, so a reinstall brings them back.
6. **Maintainer:** I push the tag `v<version>`. About 20 minutes later a draft release
   waits for me, with the installer, its SHA-256 and the notes. I publish it. If any
   Windows test fails, no release is created.

## Scope

**In:**
- `.github/workflows/release-windows.yml`: build, test and draft release.
- electron-builder settings for Windows (NSIS installer).
- Packaging only what the app runs. Today `app.asar` carries all 313 production
  packages (180 MB on disk), but the backend loads six packages that pull in 98 (35 MB).
  This applies to Linux too.
- A smoke test of the installed app, run on the Windows runner and usable on Linux under
  `xvfb-run`.
- The vitest suite on Windows. POSIX-only test assumptions are skipped on Windows; real
  Windows bugs are fixed.
- Release notes text with install steps and the SmartScreen note.

**Out:**
- Code signing (map decision 5), MSI, portable `.exe`, arm64, winget and the Microsoft
  Store.
- Auto-update (`release-autoupdate`), so no `latest.yml` or blockmap.
- The Linux `.deb` (`release-linux`).
- Electron fuses (turning off Node's inspector in the packaged app). That would also block
  the packaged smoke test; it comes with signing.
- Any change to upstream's workflows (`ci.yml`, `publish.yml`, `deploy-*.yml`).

## Assumptions

1. **Runner:** `windows-2025`. Its image has PostgreSQL 17 installed with the service
   stopped and disabled, user `postgres`, password `root` (runner image docs, checked).
   The workflow starts it for the smoke test.
2. **x64 only.**
3. **Installer:** NSIS, assisted, as Beekeeper Studio ships it (`oneClick: false`).
   - It installs for the current user by default, into
     `%LOCALAPPDATA%\Programs\pgconsole`, with no admin prompt. "Anyone who uses this
     computer" is offered and asks for admin.
   - The folder can be changed. It adds Start-menu and desktop shortcuts and runs
     pgconsole at the end.
   - `/S` installs silently, which the test uses.
4. **Data** stays in `%APPDATA%\pgconsole` (map decision 6). Uninstalling keeps it.
5. **Version:** `0.1.0` for the first release (decision 1). The tag must equal `v` +
   the version in `package.json`, or the workflow stops before building.
6. **Release flow, as Beekeeper's:** tag push → build and test → draft GitHub Release
   with generated notes and the installer → you publish it.
7. **Actions:** enabled on the fork (checked). The repository is public, so standard
   runners cost nothing.
8. **Upstream workflows don't react to tags.** `publish.yml` runs on pushes to `main`
   (checked), so a `v*` tag on the fork triggers only this workflow.

## Design

### Workflow: `.github/workflows/release-windows.yml`

**Triggers:**

| Event | What runs |
|---|---|
| Push of a tag `v*` | Build, test, then a draft release |
| Push to a `feat/**` branch that touches `desktop/`, `server/`, `src/`, `tests/`, `scripts/`, `build/`, `package.json`, `electron-builder.config.cjs`, the lockfile or this workflow | Build and test only (a dry run). `tests/` is included because the run includes the unit tests, and a manual run can't start one before the workflow is on `main`. |
| `workflow_dispatch` | Build and test only |

**Job `build-and-test`** (`windows-2025`, `contents: read`):
1. Check out; pnpm 10; Node 22 with the pnpm cache; `pnpm install --frozen-lockfile`.
2. On a tag: stop unless the tag is `v` + the `package.json` version.
3. `pnpm test --run`.
4. `pnpm build`, `node scripts/build-desktop.mjs`, then
   `electron-builder --win nsis --x64 --publish never`.
5. Start PostgreSQL, then load `tests/desktop-smoke/seed.sql`: a login `pgc_user`, a
   database with `customers` (3 rows) and `orders`.
6. Install with `/S`. Run the smoke test against the installed `pgconsole.exe`. Uninstall
   with `/S`, and check that the program folder is gone and `%APPDATA%\pgconsole` is
   still there.
7. Upload the installer, its SHA-256, the screenshots and the logs as workflow artifacts
   (kept 14 days), whatever the outcome.

**Job `release`** (tag only; `ubuntu-latest`; `contents: write`; needs `build-and-test`):
downloads the installer artifact and runs `gh release create <tag> --draft
--generate-notes --title "pgconsole <version>"`. It attaches the installer and puts its
SHA-256 and `build/release-notes.md` (install steps, SmartScreen) at the top of the
notes. Only this job can write to the repository.

### What goes in the package (all platforms)

- `electron-builder.yml` becomes `electron-builder.config.cjs`, so the file list can be
  computed. It packs `dist/**` without source maps, `package.json`, and only the
  dependency closure of the six packages the server loads (`pg`, `postgres`, `express`,
  `@libpg-query/parser`, `@electric-sql/pglite`, `@electric-sql/pglite-socket`).
- A small Electron-free function computes that closure from `node_modules` at build time,
  so it follows dependency changes without a hand-kept list.
- **Windows settings:**
  - the icon from `build/icon.png` (electron-builder makes the `.ico`);
  - NSIS as in assumption 3;
  - the artifact name `pgconsole-Setup-${version}.exe`.

### Smoke test: `tests/desktop-smoke/smoke.mjs`

A Node script using Playwright's Electron driver. It takes the app's executable, a
database login and an output folder, and runs on Windows (installed app) and on Linux
(`release/linux-unpacked/pgconsole` under `xvfb-run`). It checks the desktop-shell
success criteria on the real package:

1. **Window:** one window titled pgconsole at `app://pgconsole/`, the first-run screen,
   and `app.isPackaged`. The View menu has no developer tools, and About shows the
   release version.
2. **Data:**
   - a server added through the UI, then a query showing 3 rows;
   - File → Settings and Ctrl+, open Settings; Ctrl+Enter runs the query;
   - the AI chat answers through a local stand-in endpoint with a fake key.
3. **Backend:** it listens on `127.0.0.1` only (`netstat` on Windows, `ss` on Linux),
   and answers 403 without the token.
4. **Secrets:** on Windows, the key exists only as `secret.key.os` (DPAPI), and
   `settings.json` holds no secret in plain text. On Linux, the existing fallback.
5. **Single instance:** a second launch exits and the first window stays.
6. **Crash:** killing the backend shows the dialog (stubbed). Restart brings it back,
   and the editor tab is kept.
7. **Quit:** no pgconsole process is left and the port is closed. A relaunch restores
   the window size and the editor tab.
8. **Logs:** no data key, password, API key or token-shaped string.

Screenshots of the main states go to the output folder.

### Windows details the run will prove or fix

- **Data folder and key:** `%APPDATA%\pgconsole` as the data folder, and DPAPI through
  `safeStorage` → `secret.key.os`.
- **Atomic saves:** `settings.json` is written to a temporary file and renamed over the
  old one. On Windows that rename can fail with `EPERM` while another program, such as
  an antivirus, has the file open. If the run shows it, a short retry is the fix.
- **Quit:** on Windows, `kill()` ends the backend at once, with no graceful SIGTERM. The
  backend only has to close its HTTP server, so that's acceptable; it's documented.
- **Install folder access** (found after `v0.4.0`, on your PC): when
  `AppData\Local\Programs` has an inheritable entry for an AppContainer package SID, the
  install folder inherits it, Windows denies Chromium's sandboxed processes read access,
  and Electron stops at startup with no window ("Sandboxed processes cannot read …").
  `build/installer.nsh` grants ALL APPLICATION PACKAGES (`S-1-15-2-1`) read access to the
  install folder on every install and update; the Windows job gives the runner such an
  entry before installing.

## Tech Stack

- **Existing:** electron-builder 26.18.0 (NSIS target), Electron 45.8.2, pnpm 10, Node 22.
- **GitHub Actions:** `actions/checkout@v4`, `pnpm/action-setup@v4`,
  `actions/setup-node@v4`, `actions/upload-artifact@v4`, `actions/download-artifact@v4`,
  and the preinstalled `gh` CLI. These are the same major versions as `ci.yml`.
- **New dev dependency** (decision 3): `playwright-core` 1.66.1, pinned exact, to
  drive the packaged app in the smoke test. It downloads no browsers.

## Commands

```
pnpm desktop:pack                  # Linux: unpacked app in release/linux-unpacked/ (now smaller)
pnpm desktop:pack:win              # Windows: release/pgconsole-Setup-<version>.exe
pnpm desktop:smoke <exe> <out dir> # smoke test of a built app (Linux: under xvfb-run -a)
git tag v<version> && git push origin v<version>   # release (after approval)
```

## Project Structure

```
.github/workflows/release-windows.yml   build, test, draft release
electron-builder.config.cjs             replaces electron-builder.yml
scripts/runtime-packages.cjs            dependency closure of the server's runtime packages
build/release-notes.md                  text at the top of each release
tests/desktop-smoke/smoke.mjs           smoke test of a packaged app
tests/desktop-smoke/seed.sql            the smoke test's database
tests/desktop-runtime-packages.test.ts  unit test of the closure
```

## Testing Strategy

- **Unit (vitest):** the closure includes the six roots and their dependencies, follows
  pnpm's symlinks, and leaves out frontend-only packages (`react`, `@codemirror/*`,
  `shiki`).
- **Linux, locally:** `pnpm desktop:pack`, then the smoke test against
  `release/linux-unpacked/pgconsole` under `xvfb-run`, using the `pgc-test` container.
- **Windows:** the workflow on `windows-2025`: vitest, installer build, silent install,
  smoke test, uninstall. Dry runs on the feature branch while building this module
  (decision 4).
- **Release path:** checked once with the first real tag, after your approval.

## Boundaries

- **Always:**
  - build and test before any release;
  - create releases as drafts only;
  - give each job the fewest permissions it needs;
  - pin action and tool versions;
  - upload screenshots and logs from every Windows run.
- **Ask first:**
  - pushing a release tag, or publishing a release;
  - any dependency beyond `playwright-core`;
  - changing upstream's workflows;
  - turning on signing.
- **Never:**
  - commit built binaries;
  - put secrets in the repository or in logs;
  - publish a release automatically;
  - let a tag trigger anything that publishes to npm, Docker Hub or Cloudflare.

## Success Criteria

1. **Windows dry run passes on `windows-2025`:**
   - vitest passes on Windows;
   - the NSIS installer builds;
   - a silent install works;
   - every smoke-test check passes on the installed app;
   - the silent uninstall removes the program and keeps `%APPDATA%\pgconsole`;
   - the installer, its SHA-256, screenshots and logs are uploaded.
2. **Smaller package:** `app.asar` holds `dist/` and only the server's runtime closure,
   with none of `react`, `@codemirror/*`, `shiki` or Tailwind. The installer size and
   the Linux unpacked size are recorded.
3. **Linux still works:** `release/linux-unpacked/pgconsole` passes the same smoke test
   under `xvfb-run`.
4. **Wrong tag:** a tag that doesn't match the `package.json` version fails before
   building, and no release is created.
5. **Release:** a matching tag gives a draft release titled `pgconsole <version>`, with
   the installer, its SHA-256, the install and SmartScreen note, and generated notes.
   Nothing is published automatically.
6. **No regressions:**
   - `pnpm build`, `pnpm test:api`, full vitest, the strict type check and touched-file
     lint pass on Linux;
   - upstream's workflows are unchanged.

## Decisions (2026-12-21)

1. **Version:** the desktop app gets its own version line, starting at `0.1.0`
   (tag `v0.1.0`), so it isn't confused with upstream's 1.3.0 server releases. Merging
   upstream can conflict on the `version` line; keep ours.
2. **Installer:** NSIS, assisted, as Beekeeper Studio ships it: per-user by default, and
   the folder can be changed.
3. **`playwright-core`** 1.66.1 becomes a dev dependency for the smoke test.
4. **Dry runs:** while this module is built, the feature branch may be pushed so the
   Windows workflow runs. Each run is build and test only, with no tag and no release.
