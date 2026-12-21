# Implementation Plan: release-autoupdate

Active module: `release-autoupdate` ([SPEC-release-autoupdate.md](../../SPEC-release-autoupdate.md),
approved 2026-12-21). Index: [CAPABILITY-MAP.md](../../CAPABILITY-MAP.md). Previous module:
[done/connection-transfer-plan.md](connection-transfer-plan.md).
Detailed tasks: [release-autoupdate-todo.md](release-autoupdate-todo.md). Archive both files to `tasks/done/` when the module is done.

Status: **Approved 2026-12-21.** One commit per task on
`feat/desktop-settings`. The branch is pushed for CI dry runs in Task 5; the tag `v0.3.0`
is pushed only after your approval at Checkpoint C.

## Overview

1. **Update policy, test-first:** a module without Electron that decides when to check,
   records **Remind me later** (7 days) and the setting in `updates.json`, and writes the
   prompt's text.
2. **Release files and `0.3.0`:** a `publish: github` setting so every build carries
   `app-update.yml` (and `package-type` in the `.deb`) and writes `latest*.yml`; version
   `0.3.0`. Checked on a local `.deb`.
3. **Update test, red:** `tests/desktop-smoke/update.mjs` points a packaged app at a
   local web server that serves the next patch version, answers the prompt as the user
   would, and checks each step. It fails on today's app (no prompt).
4. **The updater:** `electron-updater` wired into the main process: the startup check, the
   prompt, download and install, the two Help items, `logs/updater.log`. The update test
   passes here; the full smoke test still passes.
5. **CI:** both jobs also build the next patch version, then update the installed app to it
   (Windows: the silent installer; Linux: `pkexec` and `dpkg`). The release job attaches
   `latest.yml`, `latest-linux.yml` and the `.blockmap`. Dry runs until green.
6. **Release:** after your review, the tag `v0.3.0`; once you publish it, an installed
   `0.3.0` checks the real feed and reports that it is the latest version.

## Architecture Decisions

- **Electron-free policy, Electron-side wiring:** `desktop/update-policy.ts` is unit-tested
  like `window-state.ts`; `desktop/updater.ts` holds the `electron-updater` calls and the
  dialogs, and is tested in the packaged app.
- **Which copies update themselves:** Windows installs, and Linux installs whose
  `resources/package-type` is `deb`. Anything else (a folder build, `electron .`) never
  checks at startup, and **Check for Updates…** says it can't update itself, with the
  Releases page.
- **Tests never change production code paths:** the update test rewrites the app's own
  `resources/app-update.yml` to a local `generic` feed (restored afterwards) and turns
  the check on or off through `updates.json` in its data folder. No environment-variable
  switches in the app.
- **The next version for tests** is the same build packed again with
  `extraMetadata.version` raised by one patch, through a small wrapper config in
  `tests/desktop-smoke/`, so `electron-builder.config.cjs` stays the only real config.
- **No real Linux install on your computer:** local runs put a stand-in `pkexec` first on
  the app's `PATH` that fails like a cancelled password prompt. This tests the cancel path,
  and the real `pkexec` never shows a prompt on your screen. CI runs the real install.
- **The main smoke test turns the startup check off** (`updates.json`), so its 19 checks
  never depend on GitHub.

## Task List

### Phase 1: Foundation
- [x] Task 1: Update policy and its unit tests
- [x] Task 2: Release files (`publish: github`) and version `0.3.0`

### Checkpoint A: Foundation
- [x] vitest, `pnpm build`, `pnpm test:api`, `tsc -b`, the strict check, touched-file lint (vitest 855)
- [x] The local `.deb` carries `app-update.yml` (github, `Dhruv-2911/pgconsole`) and `package-type` = `deb`; `release/latest-linux.yml` names the `.deb` with its SHA-512 and size; smoke 19/19

### Phase 2: The updater, locally
- [x] Task 3: Update test, red on today's app
- [x] Task 4: The updater: startup check, prompt, download, install, Help items

### Checkpoint B: Local
- [x] The update test passes on the `.deb` build's folder: prompt at startup, nothing downloaded before **Install**, **Remind me later** holds across a relaunch, **Check for Updates…** offers it again, the download matches its SHA-512, and the stand-in `pkexec` gives the "wasn't installed" message with the old version still running
- [x] Smoke 19/19; screenshots of the real prompt from Xvfb reviewed (vitest 857)

### Phase 3: Both systems
- [x] Task 5: Workflow: the next version, the update test with a real install, the release files; dry runs

### Checkpoint C: Complete
- [x] A dry run is green on both systems: Windows and Linux each update the installed app to the next patch version, servers kept (run 50802182324, `7264fda`: 7 of 7 on each)
- [x] All 6 spec success criteria checked, with evidence; `CAPABILITY-MAP.md` and `.claude/CLAUDE.md` updated; branch pushed
  1. `update.mjs` on both systems in CI: the startup prompt names 0.3.1 with **Install** and **Remind me later**; only `latest.yml` / `latest-linux.yml` is requested before **Install**.
  2. Windows: the installer runs silently, puts 0.3.1 in place and starts `pgconsole.exe --updated`; Linux: `pkexec` (the desktop's password prompt; a polkit rule answers it on the runner only) runs one `apt install` of the `.deb` and the app comes back. Both read 0.3.1 with the server saved before the update (same data folder, so settings too). A cancelled prompt: the local run with stand-ins asks once, shows "pgconsole wasn't updated" and stays on 0.3.0.
  3. **Remind me later** writes `remindAfter` 7 days ahead (unit tests: suppressed until then, and no longer) and a relaunch neither asks nor checks; **Check for Updates…** then checks and offers it; with **Check for Updates at Startup** turned off from the Help menu, a relaunch makes no request.
  4. With the feed on a closed port, startup shows nothing, `updater.log` notes the failed check and the app answers.
  5. Both jobs upload `latest.yml` / `latest-linux.yml` next to the packages and the Windows `.blockmap`; their SHA-512s and sizes match the packages; the release job attaches them after the same check. A draft is never offered: electron-updater reads only published GitHub releases; Task 6 checks that the public releases feed doesn't list the `v0.3.0` draft.
  6. The CI update test passes on both systems; vitest 857 (CI, both), `pnpm build` (both jobs), smoke 19/19 on both, `check-deb.sh` on all three images; `pnpm test:api` ran at `c177dde` (no app code changed since); `tsc -b`, the strict check and touched-file lint pass on `HEAD`.
- [x] **Human review before the release tag** (you approved the tag on 2026-12-21)

### Phase 4: Release
- [x] Task 6: Tag `v0.3.0` (with your approval); after you publish, an installed `0.3.0` says it is the latest version

## Parallelization

Done in order in one session. Task 3 needs Task 2's release files; Task 4 makes Task 3
pass; Task 5 needs both.

## Risks and Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| `pkexec` on the CI runner has no password agent, so the real Linux install fails | High | A polkit rule on the runner only lets the runner user run it; if the runner has no `pkexec`, electron-updater falls back to `sudo`, which is passwordless there |
| The real `pkexec` prompt appears on your screen during local tests | High | The stand-in `pkexec` on the app's `PATH` in every local run; the real install runs only in CI |
| `electron-updater` doesn't bundle cleanly into `main.cjs` (its updaters are loaded with `require`) | Med | They are literal paths, which esbuild bundles; Task 4 checks the packaged app. Otherwise ship it as an external runtime package |
| Packing a second version makes each CI job longer | Med | Only the package is rebuilt (no second `pnpm build`); about 2–4 minutes a job |
| On Windows the updated app starts outside Playwright's control | Med | The test waits for the installer to finish, then launches the installed app itself and reads its version |
| A copy that can't update (folder build) shows the prompt or an error at startup | Low | Startup checks only run where the policy says the copy can update; **Check for Updates…** explains it |
| `desktop:pack` publishes once a `publish` setting exists | Low | It gets `--publish never`, as the other pack scripts have |

## Open Questions

None.
