# Implementation Plan: release-windows

Active module: `release-windows` ([SPEC-release-windows.md](../SPEC-release-windows.md),
approved 2026-12-21). Index: [CAPABILITY-MAP.md](../CAPABILITY-MAP.md). Previous module:
[done/desktop-shell-plan.md](done/desktop-shell-plan.md).
Detailed tasks: [todo.md](todo.md). Archive both files to `tasks/done/` when the module is done.

Status: **Approved 2026-12-21.** One commit per task on
`feat/desktop-settings`. The branch is pushed for Windows dry runs from Task 4 on (spec
decision 4); the release tag is pushed only after your approval at Checkpoint C.

## Overview

1. **Smaller package first, on Linux:** package only the server's runtime packages, and
   prove the trimmed Linux app still works. This is testable here, and it shrinks the
   Windows installer before the first Windows build.
2. **A smoke test in the repo:** the scratchpad end-to-end scripts become one script,
   `tests/desktop-smoke/smoke.mjs`, that passes or fails. It runs against the Linux
   package here and the installed app on Windows.
3. **Windows:** the NSIS settings, version `0.1.0`, and the workflow's build-and-test
   job. Dry runs on the Windows runner until it's green; each Windows fix is its own
   commit.
4. **Release:** the draft-release job, then the first tag `v0.1.0` after your approval.

The browser version, TOML mode, demo mode and upstream's workflows stay unchanged.

## Architecture Decisions

- **The file list is computed, not hand-kept.** `scripts/runtime-packages.cjs` walks
  `node_modules` from the six packages the server loads, following pnpm's symlinks, and
  returns their dependency closure. `electron-builder.config.cjs` excludes
  `node_modules/**` and adds back `node_modules/<name>/**` for each package in the
  closure. A dependency change needs no edit.
- **One smoke test for both systems.** The script takes the executable and a database
  login. Where Linux and Windows differ, it branches inside:
  - listening ports: `ss` on Linux, `netstat -ano` on Windows;
  - processes: `ps` or `tasklist`;
  - the key file: plain `secret.key` with `--password-store=basic` on Linux,
    `secret.key.os` from DPAPI on Windows.

  It exits non-zero and lists the failed checks, so CI can rely on it.
- **The smoke test opens a named database.** It finds the connection for the seeded
  database through `ListConnections` instead of relying on picker order. Picker order
  differs between `pgc-test` and the runner's PostgreSQL.
- **The tag check is a script, not inline YAML.** `scripts/check-release-tag.mjs`
  compares the tag with `package.json` and is unit-tested. A wrong tag therefore never
  has to be pushed to prove it fails (success criterion 4).
- **Two jobs, least privilege.** `build-and-test` runs on `windows-2025` with read-only
  access. `release` runs only for tags, on `ubuntu-latest`, with `contents: write`, and
  only after `build-and-test` passes. It creates a draft release with `gh`.
- **No electron-builder publishing.** `--publish never`. The release job attaches the
  installer itself, so no updater files (`latest.yml`, blockmap) are made before
  `release-autoupdate`.

## Task List

### Phase 1: Smaller package and the smoke test (Linux, local)
- [x] Task 1: Package only the server's runtime packages (`runtime-packages.cjs`, `electron-builder.config.cjs`)
  - 2026-12-21: `tests/desktop-runtime-packages.test.ts` (5 tests) failed first, then passed. The fake pnpm layout uses directory junctions with absolute targets, so it also runs on Windows without admin rights.
  - **List source:** `scripts/build-server.mjs` keeps the one list. Upstream's `check-docker-deps.mjs` and `gen-runtime-package.mjs` parse its literal `external: [...]` array with a regex, so the list can't move. `runtime-packages.cjs` reads it the same way.
  - **Exclusion by name:** the config excludes the 211 production packages the backend doesn't need (`!node_modules/<name>{,/**}`), which works whatever order electron-builder applies patterns in. A package both sides use stays. The config is `electron-builder.config.cjs`, passed with `--config`.
  - **Result:** `app.asar` holds exactly the 98-package runtime closure plus `dist/`. No `react`, `@codemirror/view`, `shiki`, `tailwindcss`, `lightningcss` or `@ai-sdk/*` (the server bundles those), and no `app.asar.unpacked`.
  - **Sizes:** `app.asar` 156 MB → 53.7 MB; `app.asar.unpacked` 24 MB → none; Linux unpacked 455 MB → 329 MB, of which Electron is 275 MB.
  - **Packaged run** (scratchpad `pack7.mjs`, `xvfb-run`): first run, a server and a query (3 rows), the AI chat, loopback with 403 without the token, crash → Restart, File → Quit with nothing left, a new port on relaunch, and no secrets in the logs. The SQL parser's WASM and PGlite load from the trimmed `app.asar`.
- [x] Task 2: Smoke test in the repo (`playwright-core`, `tests/desktop-smoke/`, `pnpm desktop:smoke`)
  - 2026-12-21: `playwright-core` 1.66.1 added as an exact dev dependency.
  - **Cross-platform without OS tools:** `smoke.mjs` finds the backend through Electron's `app.getAppMetrics()` (the utility process named `pgconsole backend`) and its port from the backend's log line. Processes are checked by pid. "Loopback only" is tested by connecting to the port on the machine's LAN address, which must fail.
  - **17 named checks:** start at `app://pgconsole`, first run, no developer tools, About versions, loopback and 403, key storage, add server, query with Ctrl+Enter, File → Settings and Ctrl+, without a reload, AI provider with its model list, AI chat SQL that runs, encrypted `settings.json`, single instance, crash → Restart with the tab kept, File → Quit with nothing left, a relaunch restoring size and tab, and clean logs.
  - **Runs:**
    - against `release/linux-unpacked/pgconsole` under `xvfb-run` with `pgc-test` (`app_one`): 17 of 17, exit 0;
    - with a fresh `postgres:17` container (`postgres`/`root`, as on the runner) loaded from `seed.sql`: 17 of 17, exit 0, container removed afterwards;
    - pointed at a plain Electron binary: the first check fails ("title Electron") and the run stops after 1 s with exit 1.
  - **`xvfb-run` exit codes:** when its cleanup fails, `xvfb-run` exits 5 and leaves Xvfb running. The script's own exit code was checked directly, and leftover Xvfb servers were stopped by pid. To note for `release-linux` CI.
  - **Smoke design fixes:** the AI stand-in answers a one-row query (Asha only), so the check can't pass on the earlier three-row result. The relaunch check opens the seeded database itself, because editor tabs are kept per database. The first check is a precondition: the run stops if the app isn't pgconsole.
  - Vitest: 36 files / 800 tests; the smoke script isn't collected. eslint clean.

### Checkpoint A: Linux
- [x] The trimmed Linux package passes the smoke test under `xvfb-run`, against `pgc-test` and against a fresh PostgreSQL 17 container loaded from `seed.sql`
- [x] Sizes recorded; full checks (vitest, `pnpm build`, `pnpm test:api`, `tsc -b`, strict check, touched-file lint)
  - 2026-12-21: smoke 17/17 twice (Task 2); sizes in Task 1. Vitest 36 files / 800 tests, `pnpm build`, `pnpm test:api`, `tsc -b`, the strict check, and eslint on the Task 1–2 files pass.

### Phase 2: Windows
- [x] Task 3: Windows settings and version `0.1.0` (NSIS config, `desktop:pack:win`, release notes, `check-release-tag.mjs`)
- [x] Task 4: Workflow build-and-test job; Windows dry runs until green

### Checkpoint B: Windows
- [x] A dry run on `windows-2025` is green: vitest, installer, silent install, smoke test, uninstall check
- [x] Screenshots from the Windows run reviewed; installer size recorded
  - 2026-12-21, run 50747853583 (`abf36c5`): vitest 37 files, 803 passed + 2 skipped (POSIX modes); installer `pgconsole-Setup-0.1.0.exe` 125.8 MB, SHA-256 `f983074a…805338` (checked after download); smoke 17/17 on the installed app, including DPAPI key storage, loopback only, crash → Restart, Quit; uninstall removed the program folder and kept `%APPDATA%\pgconsole`. The release job was skipped. Screenshots of first run, query, Settings, AI chat and relaunch look right at the runner's 1024×768. Two earlier runs failed on things now fixed: `src/gen` not generated before the tests, and the restore check's window wider than that screen.
- [x] **Human review before the release tag** (2026-12-21: "yes, push the v0.1.0 tag")

### Phase 3: Release
- [x] Task 5: Release job (draft release with the installer, SHA-256 and notes); the draft itself is checked at Checkpoint C

### Checkpoint C: Complete
- [x] With your approval, tag `v0.1.0` pushed; the draft release has the installer, SHA-256 and notes; you publish it
  - 2026-12-21: tag pushed with approval (annotated, on `4a7f755`). Run 50769267622: tag check passed, vitest 803 + 2 skipped, smoke 17/17, uninstall kept `%APPDATA%\pgconsole`, then a draft "pgconsole 0.1.0" with `pgconsole-Setup-0.1.0.exe` (125.8 MB) and its `.sha256`; GitHub's asset digest equals the SHA-256 in the notes (`23598471…f6b878`). Publishing is yours: per `release-linux` decision 1, the draft is published as Windows-only.
- [x] All 6 spec success criteria checked, with evidence; `CAPABILITY-MAP.md` and `.claude/CLAUDE.md` updated; branch pushed
  - 1 Windows run green (Checkpoint B); 2 asar contents and sizes (Task 1; installer 125.8 MB); 3 Linux smoke 17/17 (Tasks 2–4); 4 wrong tags fail the unit test, and the workflow runs that check before building, with `release` needing the build (not tried with a real bad tag); 5 the draft above; 6 on Linux `pnpm build`, `pnpm test:api`, vitest 37 files / 805 tests, the strict check and touched-file lint pass, and only `release-windows.yml` is added under `.github/workflows/`.

## Parallelization

Done in order in one session. Tasks 1 and 2 both need a built Linux package. Tasks 3–5
all edit the workflow or its build config, so they run in sequence.

## Risks and Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| electron-builder ignores `files` patterns under `node_modules`, or its pnpm collector puts packages where the patterns don't match | High | Checked first in Task 1, by listing `app.asar`. Fallback: a staging folder holding `dist/`, a minimal `package.json` and a copy of only the closure, built with `directories.app`. |
| Windows-only failures: path separators, the atomic rename (`EPERM`), `safeStorage` on DPAPI, `kill()` semantics | Medium | The dry runs find them. Every run uploads logs and screenshots. Fixes are small separate commits, each with a test where one fits. |
| Tests that assert POSIX file modes fail on Windows (`settings-secrets`, `settings-toml-import`, `settings-service`, `desktop-data-key`) | Low | Those assertions are skipped on `win32`, the rest of each test still runs, and the skip says why. |
| Playwright's Electron driver doesn't attach to the installed app | Medium | Try the unpacked `release/win-unpacked/pgconsole.exe` first in the same run. If only that works, the smoke test uses it, and the install is checked separately (files, shortcuts, uninstall). |
| PostgreSQL on the runner won't start, or `pg_hba` rejects password logins over TCP | Low | The image docs list the service and password. Fallback: `pg_ctl start` with the image's `PGDATA`, and a `pg_hba` line for `127.0.0.1` in the seed step. |
| Long `node_modules` paths on Windows | Low | The runner has long paths enabled. If the install fails, set pnpm's `virtual-store-dir-max-length` in the workflow only. |
| SmartScreen can't be checked on the runner; it only applies to downloaded files | Low | Documented in the release notes; you see it on the first download. |

## Decisions (2026-12-21)

From the spec:
1. version `0.1.0`;
2. assisted NSIS installer, per-user by default;
3. `playwright-core` 1.66.1 as a dev dependency;
4. dry-run pushes of the feature branch while this module is built.
