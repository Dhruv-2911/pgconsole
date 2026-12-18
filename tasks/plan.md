# Implementation Plan: server-connections

Active module: `server-connections` ([SPEC-server-connections.md](../SPEC-server-connections.md),
approved 2026-12-18). Index: [CAPABILITY-MAP.md](../CAPABILITY-MAP.md). Previous module:
[done/settings-store-plan.md](done/settings-store-plan.md).
Detailed tasks: [todo.md](todo.md). Archive both files to `tasks/done/` when the module is done.

Status: **Approved 2026-12-18.** One commit per task on `feat/desktop-settings`; push
at Checkpoint C.

## Overview

Backend first: database discovery, then `settings.v1.SettingsService`, then the two
connection fields that let the UI group databases by server. Frontend second: the
grouped picker, the Settings page, the server dialog, TOML import, the first-run screen,
and the once-per-session auto-refresh. Every task leaves the app working. TOML mode must
look and behave exactly as today throughout.

## Architecture Decisions

- **Discovery is a plain module** (`server/lib/settings/discovery.ts`) on top of the
  existing `withConnection()`. The RPC layer only adds the settings-mode guard, error
  mapping and cache clearing.
- **The store gains one read helper,** `getServerConnectionDetails(id)`, so discovery
  can use a saved server's decrypted password without it ever leaving the server
  process.
- **Discovery status** (`last_refreshed_at`, `last_error`) lives in memory in the
  service, keyed by server id, and resets on each launch. That reset is what makes
  "auto-refresh at most once per session" work.
- **Auto-refresh is decided in the frontend:** a pure `shouldAutoRefresh()` plus a hook
  that calls `RefreshServerDatabases` for the selected database's server only. The
  server does no sweeping of its own.
- **Grouping uses two optional fields** (`server_id`, `server_name`) on
  `ConnectionConfig` and the `Connection` message. They're empty in TOML mode, so the
  picker there renders as today.
- **Proto3 `optional string password`:** absent keeps, `""` clears, any other value
  replaces. This maps one-to-one onto the store's rules.
- **No new dependencies.** UI checks use a throwaway Playwright script in the scratchpad
  (`playwright-core`, installed there only) driving the installed Google Chrome.

## Task List

### Phase 1: Backend
- [x] Task 1: Discovery module (`discoverDatabases`, `testServer`, plain error messages), tested against PGlite
- [x] Task 2: `SettingsService` part 1: proto, settings-mode guard, `ListServers`, `SaveServer` (with discovery), `DeleteServer`, cache clearing
- [x] Task 3: `SettingsService` part 2: `TestServer`, `RefreshServerDatabases`, `ImportToml`; routing (proxy, SPA fallback)
- [x] Task 4: `server_id` / `server_name` on connections, for grouping

### Checkpoint A: Backend
- [x] Targeted and full vitest suites pass; strict type check and lint clean on touched files
- [x] Every RPC works over HTTP (Connect JSON via `curl`) in settings mode against PGlite (checked against Postgres 17 in Docker: discovery skipped the revoked and template databases, a wrong password kept the server and its list, no response held a password), and returns `FailedPrecondition` in TOML mode
- [x] `pnpm build` and `pnpm test:api` pass (TOML regression)

### Phase 2: Frontend
- [x] Task 5: Grouped connection picker (`groupConnectionsByServer`, `shouldAutoRefresh`)
- [x] Task 6: Settings plumbing and the `/settings` page with a read-only servers list
- [x] Task 7: Server dialog (add, edit, test, save), delete confirmation, refresh action, header Settings button
- [x] Task 8: TOML import dialog, first-run empty state, once-per-session auto-refresh

### Checkpoint B: End to end
- [x] The spec's manual checks pass against Postgres 17 in Docker: discovery lists exactly the databases the login can `CONNECT` to; wrong password and stopped server give plain errors; add, edit, refresh and delete show up in the picker without a reload; TOML import; empty state; auto-refresh fires once for the selected server only
  - 2026-12-18, headless Chrome against the built server in settings mode: discovery listed `app_one`, `app_two`, `app_three` and `postgres` (open to PUBLIC by default) and left out `secret_db` (CONNECT revoked) and the templates. A wrong password gave "Authentication failed"; a refused port gave "Can't reach…" with the `listen_addresses` / `pg_hba.conf` / firewall hint; a paused container gave "Timed out connecting…" after 10 s; each save kept the server. Add, rename, refresh after `CREATE DATABASE app_four`, and delete all reached the picker with one page load. The import of `tests/pgconsole.test.toml` reported 1 server, 1 database and 3 skipped sections. A fresh data dir showed "No servers yet", and Add server worked from it. With three servers and a restarted backend: app load sent 1 refresh (the open database's server), switching to a second server sent 1, and switching back, a third database and a page reload sent 0; the third server was never contacted.
  - `pnpm dev:settings`: the Vite proxy forwards `/settings.v1.SettingsService`. In TOML mode the picker screenshot is byte-identical to the pre-change build, `/settings` makes no settings calls, and there's no Settings button.
- [x] Screenshots of the Settings page, the dialog and the grouped picker shared for review
- [x] **Human review before Checkpoint C** (approved 2026-12-18 with "push it now"; Ping limited to the open server at the same review)

### Checkpoint C: Complete
- [x] All 11 spec success criteria checked, with evidence (below)
- [x] Full suite, `npx tsc -b`, `pnpm build`, `pnpm test:api`, strict check and touched-file lint pass
- [x] `CAPABILITY-MAP.md` updated; push to `origin/feat/desktop-settings`

| # | Criterion | Evidence (2026-12-18) |
|---|---|---|
| 1 | Add from Settings; Test shows version and databases; Save groups them in the picker without a reload | Chrome flow: Test showed "PostgreSQL 17.10 · 4 databases", Save then showed the "Docker 17" group in the picker, with one page load for the whole flow |
| 2 | Discovery lists exactly the databases the login can `CONNECT` to | PGlite tests leave out the templates. On Postgres 17 the result excluded `secret_db` (CONNECT revoked from PUBLIC), `app_three` with `ALLOW_CONNECTIONS false`, and `template0`/`template1` |
| 3 | Refresh adds and removes; a failed refresh keeps the list and shows the error | Service tests: a dropped database disappears, and a failed refresh keeps the list and sets `last_error`. Chrome: `CREATE DATABASE app_four` showed up after Refresh |
| 4 | Edit (password and host change) and Delete take effect at once; a host change clears caches | Chrome: a rename and a delete reached the picker. `curl`: an edit with a new host and a re-typed password found 6 databases. A service test checks that save and delete clear the connection and schema caches |
| 5 | An unreachable server or wrong password still saves, with a plain error and no password | Service tests. Chrome: "Offline box" was saved with "Can't reach…". `curl`: a wrong password kept the server with "Authentication failed…". A paused container gave "Timed out connecting…" after 10 s |
| 6 | No sweep; auto-refresh at most once per session, on first open; an offline server keeps its list | Chrome with 3 servers and a restarted backend: refresh counts were 1 on load, +1 on switching to a second server, then 0 on switching back, 0 on a third database and 0 after a reload; the third server was never contacted. `shouldAutoRefresh` unit tests. Ping is limited to the open server |
| 7 | TOML import shows the report; imported servers keep the TOML's databases until the first refresh | Chrome: the report listed 1 server, 1 database and 3 skipped sections with reasons. A service test confirms the list is `['app']` and no discovery ran |
| 8 | First-run empty state with Add server | Chrome: a fresh data dir showed "No servers yet", and Add server there opened the editor on the new server |
| 9 | TOML and demo mode: `FailedPrecondition`, no Settings button, picker unchanged; `pnpm test:api` passes | `curl` returned `failed_precondition` in both modes. Chrome found 0 Settings buttons in both. The TOML picker screenshot is byte-identical to the pre-change build, and the demo picker is the usual flat list. `test:api` passes |
| 10 | No response or log line contains a stored password | Service test "never puts the password in a response"; all `curl` responses; a search of 8 server logs and every `settings.json` found no plaintext password |
| 11 | `tsc -b`, build, full vitest suite, strict check, touched-file lint | `tsc -b` exit 0; build OK; 27 files / 675 tests pass; strict check clean on touched files; eslint exit 0 on every `.ts`/`.tsx` changed since the last push |

## Parallelization

Tasks 2–4 are sequential, because they share the proto and service files. Task 5 needs
only Task 4. Tasks 6–8 build on each other. With a single agent, run them in order.

## Risks and Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| PGlite may not behave like Postgres for `pg_database` / `has_database_privilege`, so the automated discovery test may not be meaningful | **Closed (Task 1):** PGlite runs the query faithfully. Task 1 goes first. If PGlite falls short, the integration test runs against Postgres 17 in Docker instead (skipped when Docker isn't available), and the PGlite test is reduced to connection and error paths. |
| One server with many databases floods the picker | Low | Grouping keeps each server's databases together. A filter box is out of scope; add it later if needed. |
| The existing "Ping" item in the picker tests every connection, which in settings mode means every database of every server | Low | It only runs when clicked, so it doesn't break the no-mass-ping rule. Left unchanged; flagged to the user. |
| A host change leaves a stale server version or AI schema | Medium | `SaveServer`, `RefreshServerDatabases` and `DeleteServer` clear both caches for the server's connection IDs; covered by a service test. |
| No component tests exist for the frontend | Medium | Logic that can be pure (grouping, auto-refresh decision) is unit-tested. Pages are checked with the headless-Chrome script and screenshots at Checkpoint B. |
| Changing the shared picker breaks TOML mode | Medium | Grouping applies only when `server_name` is set. Task 5 includes a TOML-mode screenshot or render check. |

## Open Questions

None.
