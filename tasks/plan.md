# Implementation Plan: release-autoupdate

Active module: `release-autoupdate` ([SPEC-release-autoupdate.md](../SPEC-release-autoupdate.md),
approved 2026-12-21). Index: [CAPABILITY-MAP.md](../CAPABILITY-MAP.md). Previous module:
[done/connection-transfer-plan.md](done/connection-transfer-plan.md).
Detailed tasks: [todo.md](todo.md). Archive both files to `tasks/done/` when the module is done.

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
- [ ] Task 1: Update policy and its unit tests
- [ ] Task 2: Release files (`publish: github`) and version `0.3.0`

### Checkpoint A: Foundation
- [x] vitest, `pnpm build`, `pnpm test:api`, `tsc -b`, the strict check, touched-file lint (vitest 855)
- [x] The local `.deb` carries `app-update.yml` (github, `Dhruv-2911/pgconsole`) and `package-type` = `deb`; `release/latest-linux.yml` names the `.deb` with its SHA-512 and size; smoke 19/19

### Phase 2: The updater, locally
- [ ] Task 3: Update test, red on today's app
- [ ] Task 4: The updater: startup check, prompt, download, install, Help items

### Checkpoint B: Local
- [x] The update test passes on the `.deb` build's folder: prompt at startup, nothing downloaded before **Install**, **Remind me later** holds across a relaunch, **Check for Updates…** offers it again, the download matches its SHA-512, and the stand-in `pkexec` gives the "wasn't installed" message with the old version still running
- [x] Smoke 19/19; screenshots of the real prompt from Xvfb reviewed (vitest 857)

### Phase 3: Both systems
- [ ] Task 5: Workflow: the next version, the update test with a real install, the release files; dry runs

### Checkpoint C: Complete
- [ ] A dry run is green on both systems: Windows and Linux each update the installed app to the next patch version, servers kept
- [ ] All 6 spec success criteria checked, with evidence; `CAPABILITY-MAP.md` and `.claude/CLAUDE.md` updated; branch pushed
- [ ] **Human review before the release tag**

### Phase 4: Release
- [ ] Task 6: Tag `v0.3.0` (with your approval); after you publish, an installed `0.3.0` says it is the latest version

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
