# Tasks: release-windows

Spec: [SPEC-release-windows.md](../SPEC-release-windows.md) · Plan: [plan.md](plan.md)

Focused tests: `pnpm test --run <file>`. "Standard checks" means:

1. `npx tsc -b`.
2. The strict server type check over touched server files and tests, with no errors in
   touched files.
3. `pnpm exec eslint <touched files>`, clean.

Linux end-to-end checks run under `xvfb-run` with a temporary data folder
(`PGCONSOLE_DESKTOP_DATA_DIR`). They use the `pgc-test` container or a throwaway
PostgreSQL 17 container. Windows checks run on GitHub Actions `windows-2025`; each run's
screenshots and logs are downloaded and looked at. Tests use fake keys and throwaway
database passwords only.

---

## Task 1: Package only the server's runtime packages

**Description:**
- **`scripts/runtime-packages.cjs`:** `runtimePackages(rootDir, roots)` returns the
  names of every package reachable from `roots` through `dependencies` and installed
  `optionalDependencies`. It resolves each one the way Node does, from the real
  (symlink-resolved) folder of the package that needs it.
- **`electron-builder.config.cjs`** replaces `electron-builder.yml`, with the same Linux
  settings plus:

  ```
  files: dist/** (no .map), package.json, !node_modules/**, node_modules/<name>/** for each runtime package
  ```
- **Roots:** the externals in `scripts/build-server.mjs` (`pg`, `postgres`, `express`,
  `@libpg-query/parser`, `@electric-sql/pglite`, `@electric-sql/pglite-socket`). A
  comment in both files ties them together.

**Acceptance criteria:**
- [x] Unit test on a fake pnpm layout in a temp folder: the closure follows symlinks and nested dependencies, includes installed optional dependencies, skips missing ones, and leaves out unrelated packages
- [x] `pnpm desktop:pack`: `app.asar` holds `dist/` and the closure (about 98 packages), with no `react`, `@codemirror/*`, `shiki`, `tailwindcss` or `lightningcss`, and no `app.asar.unpacked`
- [x] The trimmed `release/linux-unpacked/pgconsole` passes the Task 7 packaged checks from desktop-shell (scratchpad `pack7.mjs`); sizes before and after recorded

**Verification:** `pnpm test --run tests/desktop-runtime-packages.test.ts`; `pnpm desktop:pack`; listing of `app.asar`; `xvfb-run` packaged run; standard checks

**Dependencies:** None

**Files:** `scripts/runtime-packages.cjs`, `electron-builder.config.cjs` (replaces `electron-builder.yml`), `tests/desktop-runtime-packages.test.ts`, `scripts/build-server.mjs` (comment)

**Scope:** S

---

## Task 2: Smoke test in the repo

**Description:**
- `pnpm add -D -E playwright-core@1.66.1`.
- **`tests/desktop-smoke/smoke.mjs`:**

  ```
  node tests/desktop-smoke/smoke.mjs --exe <app> --out <dir> --pg-host … --pg-port … --pg-user … --pg-password … --pg-database …
  ```

  It runs the checks in the spec's Smoke test section, in a fresh temporary data folder,
  each as a named pass/fail. It saves screenshots and the backend logs to `--out` and
  exits non-zero if any check fails. It starts its own local AI stand-in endpoint.
- **`tests/desktop-smoke/seed.sql`:**
  - a login `pgc_user`;
  - a database `pgc_smoke` with `customers` (Asha IN, Ben US, Chen CN) and `orders`;
  - safe to run once on a fresh server.
- **`package.json`:** `"desktop:smoke": "node tests/desktop-smoke/smoke.mjs"`.

**Acceptance criteria:**
- [x] Against `release/linux-unpacked/pgconsole` under `xvfb-run`, every check passes with `pgc-test` and with a fresh `postgres:17` container loaded from `seed.sql`
- [x] A broken app fails the run with a non-zero exit and names the failed check (checked once with an app that isn't pgconsole)
- [x] Vitest doesn't pick the script up; no secret is printed; screenshots and logs land in `--out`

**Verification:** both Linux runs; the forced-failure run; standard checks

**Dependencies:** Task 1

**Files:** `package.json`, `pnpm-lock.yaml`, `tests/desktop-smoke/smoke.mjs`, `tests/desktop-smoke/seed.sql`

**Scope:** M

---

## Checkpoint A: Linux
- [x] All Checkpoint A items in `plan.md`

---

## Task 3: Windows settings and version 0.1.0

**Description:**
- **`electron-builder.config.cjs`:**
  - Windows: x64 NSIS target, icon `build/icon.png`, artifact name
    `pgconsole-Setup-${version}.exe`.
  - `nsis`: `oneClick: false`, `perMachine: false`,
    `allowToChangeInstallationDirectory: true`, desktop and Start-menu shortcuts,
    `runAfterFinish: true`, `deleteAppDataOnUninstall: false`.
- **`package.json`:** `version` `0.1.0`;
  `"desktop:pack:win": "pnpm build:desktop && electron-builder --win nsis --x64 --publish never"`.
- **`build/release-notes.md`:** what pgconsole is, the download, SmartScreen
  (**More info → Run anyway**), where data lives, and how to uninstall.
- **`scripts/check-release-tag.mjs <tag>`:** exits 0 only if the tag is `v` + the
  `package.json` version, otherwise 1 with a clear message.

**Acceptance criteria:**
- [x] Unit test: `v0.1.0` passes; `0.1.0`, `v0.1.1`, `v0.1.0-rc.1` and an empty tag fail (5/5, failing first)
- [x] Linux build: About says `pgconsole 0.1.0`, the editor footer shows `v0.1.0`, and the server banner says `Version 0.1.0` (smoke test on the new `pnpm desktop:pack`: 17/17; footer seen in `2-query.png`, banner in `backend.log`)
- [x] The Windows config is valid for electron-builder (checked by the Task 4 dry run)

**Evidence (2026-12-21):** vitest 37 files / 805 tests; `tsc -b` clean; eslint clean on the changed files.

**Verification:** unit test; `pnpm desktop:pack` + a short packaged run; standard checks

**Dependencies:** Task 1

**Files:** `electron-builder.config.cjs`, `package.json`, `build/release-notes.md`, `scripts/check-release-tag.mjs`, `tests/release-tag.test.ts`

**Scope:** S

---

## Task 4: Workflow build-and-test job, Windows dry runs

**Description:**
- **`.github/workflows/release-windows.yml`:** the triggers from the spec (tags `v*`;
  pushes to `feat/**` on the listed paths; `workflow_dispatch`) and job
  `build-and-test` on `windows-2025` with `contents: read`:
  1. check out, pnpm 10, Node 22, `pnpm install --frozen-lockfile`;
  2. tag check (tags only);
  3. `pnpm test --run`;
  4. `pnpm desktop:pack:win`;
  5. start PostgreSQL, load `seed.sql`;
  6. silent install;
  7. smoke test against the installed app;
  8. silent uninstall plus the leftover check;
  9. upload the installer, its SHA-256, screenshots and logs (always, 14 days).
- **Windows fixes found by the runs,** each as its own commit:
  - skip POSIX file-mode assertions on `win32`;
  - fix any real Windows bug, with a test where one fits.

**Acceptance criteria:**
- [x] A dry run on the pushed branch is green end to end (run 50747853583)
- [x] Its artifacts include the installer, its SHA-256, screenshots of first run, query, AI chat and Settings on Windows, and the backend logs
- [x] The uninstall check passes: the program folder is gone and `%APPDATA%\pgconsole` is kept
- [x] Upstream's workflows don't run on these pushes (they're limited to `main`): only Release Windows ran

**Fixes from the runs:** `f6b02f2` (key-file mode checks only off Windows), `4fa3c95` (`pnpm gen` before the tests), `abf36c5` (restore check fits the 1024×768 runner screen).

**Verification:** the Actions run (`gh run view`), downloaded artifacts, screenshots looked at

**Dependencies:** Tasks 2 and 3

**Files:** `.github/workflows/release-windows.yml`, plus small Windows fixes (tests with file-mode assertions, any app fix)

**Scope:** M

---

## Checkpoint B: Windows
- [x] All Checkpoint B items in `plan.md`
- [x] **Human review before the release tag** (2026-12-21)

---

## Task 5: Release job

**Description:**
- **Job `release`** in the workflow: tags only, `ubuntu-latest`, `contents: write`,
  `needs: build-and-test`. It downloads the installer artifact, then runs
  `gh release create "$TAG" --draft --generate-notes --title "pgconsole <version>"`
  with the installer and a notes file built from `build/release-notes.md` and the
  SHA-256.
- No other job gets write access.

**Acceptance criteria:**
- [x] Each job declares its own `permissions`; only `release` can write
- [x] A dry run on the branch skips `release` (runs 50747134568, 50747853583)
- [x] The first real tag (Checkpoint C) gives a draft with the installer, its SHA-256, the notes and generated notes (run 50769267622)

**Verification:** a dry run showing `release` skipped; the Checkpoint C tag run

**Dependencies:** Task 4

**Files:** `.github/workflows/release-windows.yml`

**Scope:** XS

---

## Checkpoint C: Complete
- [x] All Checkpoint C items in `plan.md` (publishing the draft is yours)
