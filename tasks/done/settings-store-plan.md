# Implementation Plan: settings-store

Active module: `settings-store` ([SPEC-settings-store.md](../../SPEC-settings-store.md), approved
2026-12-18). Index of all modules: [CAPABILITY-MAP.md](../../CAPABILITY-MAP.md).
Detailed tasks: [settings-store-todo.md](settings-store-todo.md). Archived here on
2026-12-18 when the module was completed.

Status: **Approved 2026-12-18.** Commit after each task on `feat/desktop-settings`; push at Checkpoint C.

## Overview

Make pgconsole start with no TOML. A local `settings.json` holds servers and AI providers
(secrets encrypted). At startup it is turned into the same in-memory `Config` that TOML
produces today, so the rest of the app is untouched. Also: an explicit `--demo` flag,
loopback-only networking in settings mode, and a one-time import of an existing
`pgconsole.toml`. No UI in this module.

## Architecture Decisions

- **One seam in `config.ts`:** extract a pure `parseConfig(content): Config` from
  `loadConfigFromString` (lines 178–780), and add `setLoadedConfig()` / `getConfigMode()`.
  Every getter keeps reading `loadedConfig`, so no consumer file changes. TOML import
  reuses `parseConfig` without touching the live config.
- **Login off by construction:** settings mode sets `auth: undefined`, so
  `isAuthEnabled()` returns false and `iam.ts:69` already grants every permission.
- **All settings connections are `lazy: true`,** so `testAllConnections()` never reaches
  its `process.exit(1)` path. It already returns early with zero connections.
- **New code lives in `server/lib/settings/`.** Upstream files get small, reviewable
  edits only, so pulling from pgplex stays practical.
- **The Host check compares only the hostname** (`localhost`, `127.0.0.1`, `[::1]`,
  any port), because the Vite dev proxy forwards `Host: localhost:5173`. The spec was
  updated for this during planning.
- **Built-in Node modules only** (`crypto`, `fs/promises`, `path`, `os`). No new
  dependencies. Validation follows the existing hand-written style in `config.ts`.

## Task List

### Phase 1: Foundation
- [x] Task 1: Baseline: install deps and record the current test, lint, type and build results
- [x] Task 2: Config seam in `config.ts` (`parseConfig`, `setLoadedConfig`, `getConfigMode`)
- [x] Task 3: Data directory and secret cipher
- [x] Task 4: Store core: load, validate, persist, and settings → `Config`

### Checkpoint A: Foundation
- [x] New and existing vitest suites pass; `npx tsc -b` is clean; no lint problems in touched files (21 files, 544 tests)
- [x] TOML-mode behavior unchanged (`tests/audit.test.ts`, `tests/mcp.test.ts`)

### Phase 2: Settings mode boots
- [x] Task 5: Mode selection, `--demo`, `--data-dir`, loopback bind, `mode` in `/api/setting`
- [x] Task 6: Host-header guard, and verify the dev proxy over loopback

### Checkpoint B: End-to-end boot
- [x] `node dist/server.mjs` (no flags) runs in settings mode on `127.0.0.1` with zero servers
- [x] `--config`, `--demo` and the Docker entrypoint behave as before; `pnpm test:api` passes
- [x] `pnpm dev:settings` loads the UI through Vite (UI, `/api/setting` and an RPC all 200 through the proxy)
- [x] **Human review before Phase 3** (user approved Phase 3 on 2026-12-18)

### Phase 3: Mutations and import
- [x] Task 7: Server mutations (`upsertServer`, `deleteServer`, `setServerDatabases`)
- [x] Task 8: AI provider mutations (`upsertAIProvider`, `deleteAIProvider`)
- [x] Task 9: `importFromToml`

### Checkpoint C: Complete
- [x] All 14 spec success criteria checked off with evidence (see Verification Evidence)
- [x] Full vitest suite, `npx tsc -b`, `pnpm build`, `pnpm test:api` pass; no lint problems in touched files
- [x] `CAPABILITY-MAP.md` status updated
- [x] Pushed to `origin/feat/desktop-settings` on 2026-12-18 at the user's request; review follows the push

## Parallelization

Task 3 doesn't depend on Task 2. Tasks 7 and 8 are independent once Task 5 is done.
Task 9 needs Tasks 7 and 8. With a single agent, run them in order.

## Risks and Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| Extracting `parseConfig` from a 600-line function changes TOML behavior | High | Mechanical move only: body unchanged, `return` instead of assign. Add an equivalence test against `tests/pgconsole.test.toml`; the existing audit and MCP suites cover the load path. Done first, so it fails fast. |
| Binding `127.0.0.1` breaks the Vite proxy or `scripts/wait-for-port.mjs`, which use `localhost` (Node may try IPv6 `::1` first) | Medium | **Closed (Task 6):** the Vite proxy and `wait-for-port` both reach the loopback-only server (Node tries IPv4 and IPv6), so no upstream file changed. |
| Changing the no-flag default from demo to settings mode surprises `npx pgconsole` users | Low (fork) | Docker keeps demo via the entrypoint. The startup log says how to get the demo (`--demo`). |
| Crash or concurrent write corrupts `settings.json` | Medium | Temp-file-then-rename writes, a single write queue, a test for concurrent upserts; a corrupt file is moved aside, never overwritten. |
| Windows: file renames can fail with `EPERM`/`EBUSY` (antivirus); POSIX mode bits are ignored | Medium | Retry the rename briefly on `EPERM`/`EBUSY`. Real Windows verification happens in `desktop-shell` / `release-windows` on a Windows CI runner. |
| `hurl` isn't installed, so `pnpm test:api` can't run locally | Low | Task 1 installs hurl 5.0.1 (the version CI uses) into `~/.local/bin`, with no sudo. |

## Baseline

Recorded 2026-12-18 on `805eb12` (Node 22.24.0, pnpm 10.34.5, hurl 5.0.1):

| Command | Result |
|---|---|
| `pnpm install --frozen-lockfile` | OK. pnpm 10 skips install scripts for `@bufbuild/buf`, `@launchql/protobufjs` and `esbuild`; all three still work (CI uses pnpm 9). |
| `pnpm gen` | OK |
| `pnpm test --run` | **Pass**: 17 files, 499 tests |
| `pnpm lint` | **Fails before any change**: 77 problems (42 errors, 35 warnings), all in `src/` (40 errors, 35 warnings) and `website/` (2 errors). `server/` and `tests/` are clean. |
| `npx tsc -b` | **Pass**, but it only covers `src/` and `vite.config.ts`. Nothing type-checks `server/` or `tests/` (esbuild and vitest strip types without checking), so the task list adds a strict `tsc --noEmit` over the files this module touches. Because `server/index.ts` imports the whole server, that check also reports 51 type errors that predate this work, in files this module doesn't touch (`query-service.ts`, `mcp.ts`, `db.ts` and others). The bar is no errors in touched files. |
| `pnpm build` | **Pass** (warnings: direct `eval` in a dependency, chunks over 500 kB) |
| `pnpm test:api` | **Pass**: 1 file, 3 requests. The client connected over IPv6 `::1`, so the loopback-bind risk in Task 6 is real. |

Because lint already fails, the lint bar for this module is **no new lint problems in
touched files**:
`pnpm exec eslint server/lib/config.ts server/index.ts server/lib/settings tests/config-seam.test.ts tests/settings-*.test.ts`
must report nothing.

## Verification Evidence (Checkpoint C, 2026-12-18)

Final run: `pnpm build` OK, `pnpm test:api` OK, `pnpm test --run` 24 files / 624 tests
(499 baseline + 125 new), `npx tsc -b` OK, strict `tsc --noEmit` 0 errors in touched
files, `eslint` clean on touched files.

| # | Spec success criterion | Evidence |
|---|---|---|
| 1 | No flags → settings mode, default data dir, logs mode and path | Task 5 smoke with `XDG_CONFIG_HOME=<tmp>`: logged `✓ Settings mode: using <tmp>/pgconsole`, created `settings.json` and `secret.key`; `tests/settings-startup.test.ts` |
| 2 | `--config` unchanged | Existing suites pass (audit, mcp, iam, …); `pnpm test:api` passes; `tests/config-seam.test.ts` equivalence test |
| 3 | `--demo` starts the demo; entrypoint passes `--demo` | Task 5 smoke: `{"demo":true,"mode":"demo"}`, listening on all interfaces as before; entrypoint run with a stub `node`: `--demo` without a config file, `--config` with one |
| 4 | `--config x --data-dir y` exits 1 | Task 5 smoke: exit 1 with message; `tests/settings-startup.test.ts` |
| 5 | Connection ids `<id>/analytics`, `<id>/app`, lazy, stable across restart | `settings-store.test.ts` › setServerDatabases › "turns each database into a connection…" |
| 6 | No plaintext secret in `settings.json` | `settings-store.test.ts` (`s3cret`, `n3w`, `sk-test`); `settings-toml-import.test.ts` (`imp0rted-pw`, `sk-imported`) |
| 7 | Secret input semantics | `settings-store.test.ts` › upsertServer: keep / clear (`null`) / clear (`''`) / replace |
| 8 | Corrupt file moved aside; `version: 2` refused; originals untouched | `settings-store.test.ts` › initSettingsStore (not JSON, invalid shape, newer version) |
| 9 | Undecryptable secret → `*_unreadable: true`, no crash | `settings-store.test.ts`: unreadable password and unreadable API key |
| 10 | Invalid input rejected with field-named errors, file unchanged | `settings-store.test.ts`: `it.each` over port, host, name, username, ssl_mode, maintenance_database, color, vendor, model, base_url, api_key |
| 11 | Loopback only; foreign Host → 403; `pnpm dev:settings` works | Final smoke: listening on `127.0.0.1:9876`, foreign Host → 403; `settings-host-guard.test.ts` (17 tests); Task 6 `dev:settings` run: UI, `/api/setting` and an RPC all 200 through the Vite proxy |
| 12 | `GET /api/setting` includes `mode` | Final smoke: `{"demo":false,"mode":"settings"}` |
| 13 | `importFromToml` behavior | `settings-toml-import.test.ts` (12 tests) |
| 14 | `tsc -b` and build pass; touched files lint-clean | Final run above |

## Open Questions

None. (Decided 2026-12-18: one commit per task.)
