# Tasks: release-autoupdate

Plan: [release-autoupdate-plan.md](release-autoupdate-plan.md). Spec: [SPEC-release-autoupdate.md](../../SPEC-release-autoupdate.md).
Status: **Approved 2026-12-21.**

---

## Task 1: Update policy and its unit tests

**Description:** `desktop/update-policy.ts`, with no Electron import:
- `loadUpdateState(file)` / `saveUpdateState(file, state)`: `{ checkAtStartup, remindAfter }`
  in `updates.json`, written like `window-state.json` (mode 0600). A missing or broken
  file gives the defaults (`checkAtStartup: true`, no reminder).
- `canSelfUpdate({ platform, packaged, packageType })`: Windows packaged, or Linux with
  `package-type` = `deb`.
- `shouldCheckAtStartup(state, now)` and `remindLater(state, now)` (now + 7 days).
- `updatePrompt({ current, next, sizeBytes, platform })`: the title, message and detail of
  the prompt; Linux adds the password line.

**Acceptance criteria:**
- [x] Tests written first fail, then pass (21 tests; red: module missing)
- [x] The reminder suppresses startup checks until 7 days have passed, and no longer
- [x] A broken or missing `updates.json` gives the defaults; saving and loading round-trips (mode 0600)

**Verification:** `pnpm vitest run tests/desktop-update-policy.test.ts`; `npx tsc -b`; lint

**Dependencies:** None

**Files:** `desktop/update-policy.ts`, `tests/desktop-update-policy.test.ts`

**Scope:** S

---

## Task 2: Release files and version `0.3.0`

**Description:** `electron-builder.config.cjs` gets
`publish: { provider: 'github', owner: 'Dhruv-2911', repo: 'pgconsole' }`;
`desktop:pack` gets `--publish never`; `package.json` goes to `0.3.0`.

**Acceptance criteria:**
- [x] `pnpm desktop:pack:deb` writes `release/latest-linux.yml` naming `pgconsole_0.3.0_amd64.deb` with its SHA-512 and size (111730016 bytes)
- [x] The `.deb` holds `/opt/pgconsole/resources/app-update.yml` (github, `Dhruv-2911`, `pgconsole`) and `package-type` = `deb` (`dpkg-deb -c` / `-x`). electron-builder names the download cache `@pgplexpgconsole-updater` after package.json's name; left as is
- [x] No build publishes anything (`--publish never` on all three pack scripts); the release-tag test passes with `0.3.0`; smoke 19/19 on the repacked app (About shows 0.3.0)

**Verification:** `pnpm desktop:pack:deb`; `dpkg-deb`; `pnpm test --run`; the smoke test under `xvfb-run`

**Dependencies:** None

**Files:** `electron-builder.config.cjs`, `package.json`

**Scope:** XS

---

## Checkpoint A: Foundation
- [x] All Checkpoint A items in `plan.md`

---

## Task 3: Update test (red)

**Description:** `tests/desktop-smoke/update.mjs` and
`tests/desktop-smoke/next-version.config.cjs` (the real config, one patch version higher,
its own output folder). The script:
- serves a folder holding the next version's package and `latest*.yml` on `127.0.0.1`,
  logging every request;
- points the app's `resources/app-update.yml` at it (`generic`), restoring the original
  afterwards; uses a fresh data folder with the startup check on;
- replaces `dialog.showMessageBox` in the main process (as the crash check does) to record
  each box and answer it;
- checks: the prompt at startup names the next version and only `latest*.yml` was requested;
  **Remind me later**, then a relaunch shows no prompt and makes no request;
  **Help → Check for Updates…** shows the prompt again; **Install** downloads the package;
- without `--install` (local), a stand-in `pkexec` first on the app's `PATH` fails like a
  cancelled password prompt: the app shows "wasn't installed" and keeps running the old
  version. With `--install` (CI), the real install runs and the app comes back as the
  next version with its servers.

**Acceptance criteria:**
- [x] On today's app (Task 2 build) the script fails at the first check: no prompt at startup (1 of 4: only "a relaunch neither asks nor checks" passes, trivially; the next version `0.3.1` built into `release/next/` with the wrapper config; `app-update.yml` restored after the run)

**Verification:** `pnpm desktop:pack:deb`; pack the next version with the wrapper config;
`xvfb-run -a node tests/desktop-smoke/update.mjs --exe release/linux-unpacked/pgconsole --next <dir> --out <dir>`

**Dependencies:** Task 2

**Files:** `tests/desktop-smoke/update.mjs`, `tests/desktop-smoke/next-version.config.cjs`

**Scope:** M

---

## Task 4: The updater

**Description:**
- `pnpm add electron-updater` (approved), bundled into `dist/desktop/main.cjs`.
- `desktop/updater.ts`: `autoDownload` and `autoInstallOnAppQuit` off; after the window has
  loaded, one startup check when `canSelfUpdate` and `shouldCheckAtStartup` allow it; the
  native prompt (**Install** default, **Remind me later**); download with taskbar progress;
  `quitAndInstall(silent, run after)`; a message for a failed download or install (with
  the old version still running); `logs/updater.log` (versions and errors only, one per
  run, the previous kept as `updater.old.log`).
- `desktop/menu.ts`: **Help → Check for Updates…** (checks now, ignoring the reminder;
  "pgconsole {version} is the latest version", the error, or "This copy of pgconsole can't
  update itself" with the Releases page) and **Check for Updates at Startup** (checkbox).
- `desktop/main.ts`: start it after the window loads; `tests/desktop-smoke/smoke.mjs`
  writes `updates.json` with the startup check off.

**Acceptance criteria:**
- [x] Task 3's script passes here (local mode), with every check (4 of 4: the prompt names 0.3.1 with "You have 0.3.0. Install downloads it (107 MB) and restarts pgconsole. Installing it asks for your password."; only `latest-linux.yml` requested before Install; Remind me later holds across a relaunch with no request; the menu offers it again; Install downloads the package; the stand-in password command is asked once and the app stays on 0.3.0 with "pgconsole wasn't updated". The Linux install uses `ELECTRON_BUILDER_LINUX_PACKAGE_MANAGER=apt`, so a cancel doesn't bring a second prompt as `dpkg -i` → `apt-get install -f` would)
- [x] Smoke 19/19; the packaged app's main bundle loads `electron-updater` (no missing module): bundled into `main.cjs`, nothing added to the package's `node_modules`; the logs check also covers `updater.log`
- [x] Screenshots from Xvfb of the real prompt and the "latest version" box look right (no window manager there, so the boxes sit at the corner without a title bar)

**Verification:** `pnpm desktop:pack:deb`; both scripts under `xvfb-run`; `npx tsc -b`; lint; vitest

**Dependencies:** Task 3

**Files:** `desktop/updater.ts`, `desktop/main.ts`, `desktop/menu.ts`, `package.json` (+ lockfile), `tests/desktop-smoke/smoke.mjs`

**Scope:** M

---

## Checkpoint B: Local
- [x] All Checkpoint B items in `plan.md`

---

## Task 5: Workflow and CI dry runs

**Description:** `release.yml`:
- each job packs the next patch version with the wrapper config after its own package;
- after the existing smoke test of the installed app: `update.mjs --install` against it
  (Windows: the installer runs silently and the updated app is launched to read its
  version; Linux: a polkit rule on the runner allows the install, as `sudo` already is);
- the `latest*.yml` files and the Windows `.blockmap` are uploaded with the packages, and
  the release job attaches them to the draft (checked like the packages);
- `build/release-notes.md`: "0.3.0 is the last version you install by hand".

**Acceptance criteria:**
- [x] A dry run is green on both systems with the real update step: run 50802182324 (`7264fda`). Windows 7 of 7: the installer put 0.3.1 in place and started `pgconsole.exe --updated`, which reads 0.3.1 with the saved server. Linux 7 of 7: `pkexec` ran one `apt install -y … pgconsole_0.3.1_amd64.deb` (the journal shows it), dpkg reads 0.3.1, the server is kept. Smoke 19/19 on both; vitest 857 (Windows 855 + 2 skipped); `check-deb.sh` passes on all three images
  - Fixes on the way. Windows: Playwright starts the app through `cmd.exe` and reports it closed only when the output pipes close; the installer inherits them, so "closed" came after the restart and the restarted app's pids counted as the old app's. The restarted app is now the main process Playwright didn't start; `taskkill /T` takes helpers with it, so gone pids are skipped. Linux: the runner had no `pkexec`, so the updater used the runner's password-free `sudo`; the job now installs `pkexec` (with the runner-only polkit rule) and requires the journal entry
  - Two checks added for success criteria 3 and 4: offline (the feed on a closed port), startup shows nothing and the app answers; with Check for Updates at Startup turned off from the Help menu, a relaunch makes no request. Locally 6 of 6 (stand-ins); in CI 7 of 7 on both
- [x] The workflow's artifacts hold `latest.yml`, `latest-linux.yml` and the `.blockmap` for `0.3.0` (run 50802182324: `windows-installer` has the installer, its `.blockmap`, `.sha256` and `latest.yml`; `linux-deb` has the `.deb`, `.sha256` and `latest-linux.yml`; each update file's SHA-512 and size match its package, checked with `openssl dgst -sha512 -binary | base64`)

**Verification:** the Actions run (job logs through `gh api`)

**Dependencies:** Task 4

**Files:** `.github/workflows/release.yml`, `build/release-notes.md`, `tests/desktop-smoke/update.mjs` (CI fixes only)

**Scope:** M

---

## Checkpoint C: Complete
- [x] All Checkpoint C items in `plan.md`

---

## Task 6: Release `v0.3.0` (after your approval)

**Description:** the annotated tag `v0.3.0`; the tag run makes the draft with both
packages, their SHA-256s, `latest.yml`, `latest-linux.yml` and the `.blockmap`. You
publish it. Then an installed `0.3.0` checks the real feed: **Check for Updates…** says
it is the latest version.

**Acceptance criteria:**
- [x] The draft holds every file above, and the update files' SHA-512s match the packages: tag `v0.3.0` (annotated, `4c7a071`) → run 50805252674 green (update test 7 of 7 on both, smoke 19/19, vitest 857, `check-deb.sh` on all three images). Draft "pgconsole 0.3.0": `pgconsole-Setup-0.3.0.exe`, its `.blockmap` and `.sha256`, `pgconsole_0.3.0_amd64.deb` and its `.sha256`, `latest.yml`, `latest-linux.yml`; downloaded again, both SHA-512s and sizes match and `sha256sum -c` passes. Not offered while a draft: without a token, `github.com/Dhruv-2911/pgconsole/releases/latest` (what electron-updater asks for the tag) answers `v0.2.0`, and the draft's `latest.yml` is 404 (the public `releases.atom` lists the bare tag `v0.3.0`, which the updater doesn't use for a stable version)
- [x] After you publish: the real-feed check from an installed `0.3.0` says it is the latest version (published 2026-12-21 13:05 UTC; the packaged 0.3.0 build with a throwaway data folder: the startup check finds no newer version and shows nothing, Help → Check for Updates… says "pgconsole 0.3.0 is the latest version"; `updater.log`: "no newer version" twice)

**Verification:** the tag run; `gh release view`; the packaged app against the real feed

**Dependencies:** Task 5, your approval

**Files:** none (the tag)

**Scope:** XS
