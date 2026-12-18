# Implementation Plan: settings-store

Active module: `settings-store` ([SPEC-settings-store.md](../SPEC-settings-store.md), approved
2026-12-18). Index of all modules: [CAPABILITY-MAP.md](../CAPABILITY-MAP.md).
Detailed tasks: [todo.md](todo.md). When this module is done, move both files to
`tasks/done/settings-store-*.md` before planning the next module.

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
- [ ] Task 1: Baseline: install deps and record the current test, lint, type and build results
- [ ] Task 2: Config seam in `config.ts` (`parseConfig`, `setLoadedConfig`, `getConfigMode`)
- [ ] Task 3: Data directory and secret cipher
- [ ] Task 4: Store core: load, validate, persist, and settings → `Config`

### Checkpoint A: Foundation
- [ ] New and existing vitest suites pass; `pnpm lint` and `npx tsc -b` are clean
- [ ] TOML-mode behavior unchanged (`tests/audit.test.ts`, `tests/mcp.test.ts`)

### Phase 2: Settings mode boots
- [ ] Task 5: Mode selection, `--demo`, `--data-dir`, loopback bind, `mode` in `/api/setting`
- [ ] Task 6: Host-header guard, and verify the dev proxy over loopback

### Checkpoint B: End-to-end boot
- [ ] `node dist/server.mjs` (no flags) runs in settings mode on `127.0.0.1` with zero servers
- [ ] `--config`, `--demo` and the Docker entrypoint behave as before; `pnpm test:api` passes
- [ ] `pnpm dev:settings` loads the UI through Vite
- [ ] **Human review before Phase 3**

### Phase 3: Mutations and import
- [ ] Task 7: Server mutations (`upsertServer`, `deleteServer`, `setServerDatabases`)
- [ ] Task 8: AI provider mutations (`upsertAIProvider`, `deleteAIProvider`)
- [ ] Task 9: `importFromToml`

### Checkpoint C: Complete
- [ ] All 14 spec success criteria checked off with evidence
- [ ] Full vitest suite, `pnpm lint`, `npx tsc -b`, `pnpm build`, `pnpm test:api` pass
- [ ] `CAPABILITY-MAP.md` status updated; **human review before commit and push**

## Parallelization

Task 3 doesn't depend on Task 2. Tasks 7 and 8 are independent once Task 5 is done.
Task 9 needs Tasks 7 and 8. With a single agent, run them in order.

## Risks and Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| Extracting `parseConfig` from a 600-line function changes TOML behavior | High | Mechanical move only: body unchanged, `return` instead of assign. Add an equivalence test against `tests/pgconsole.test.toml`; the existing audit and MCP suites cover the load path. Done first, so it fails fast. |
| Binding `127.0.0.1` breaks the Vite proxy or `scripts/wait-for-port.mjs`, which use `localhost` (Node may try IPv6 `::1` first) | Medium | Verify in Task 6. If it fails, point both at `127.0.0.1` (a two-line edit to upstream files). |
| Changing the no-flag default from demo to settings mode surprises `npx pgconsole` users | Low (fork) | Docker keeps demo via the entrypoint. The startup log says how to get the demo (`--demo`). |
| Crash or concurrent write corrupts `settings.json` | Medium | Temp-file-then-rename writes, a single write queue, a test for concurrent upserts; a corrupt file is moved aside, never overwritten. |
| Windows: file renames can fail with `EPERM`/`EBUSY` (antivirus); POSIX mode bits are ignored | Medium | Retry the rename briefly on `EPERM`/`EBUSY`. Real Windows verification happens in `desktop-shell` / `release-windows` on a Windows CI runner. |
| `hurl` isn't installed, so `pnpm test:api` can't run locally | Low | Task 1 installs hurl 5.0.1 (the version CI uses) into `~/.local/bin`, with no sudo. |

## Baseline

Filled in by Task 1.

## Open Questions

None. (Decided 2026-12-18: one commit per task.)
