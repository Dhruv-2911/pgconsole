# Tasks: server-connections

Spec: [SPEC-server-connections.md](../SPEC-server-connections.md) · Plan: [plan.md](plan.md)

Focused tests: `pnpm test --run <file>`. "Standard checks" means:

1. `npx tsc -b` (covers `src/`).
2. The strict server type check over touched server files and tests, with no errors in
   touched files. Same command as in `done/settings-store-todo.md`, plus the new files.
3. `pnpm exec eslint <touched files>`, clean.

Run `pnpm gen` after any `.proto` change.

---

## Task 1: Discovery module

**Description:** `server/lib/settings/discovery.ts`:
- `discoverDatabases(details)`: run the spec's `pg_database` query, with a 10-second
  `statement_timeout`.
- `testServer(details)`: return `{ version, databases }`.
- `describeConnectionError(err)`: turn driver errors into plain messages, never
  containing the password. For refused or timed-out connections, add the
  `listen_addresses` / `pg_hba.conf` / firewall hint.

**Acceptance criteria:**
- [ ] Against PGlite (`startDemoDatabase()`), discovery returns `['postgres']` with no templates, and `testServer` returns a version
- [ ] An unused port gives the "can't reach" message with the hint; a wrong database name gives a "database doesn't exist" message; no message contains the password
- [ ] If PGlite can't run the query faithfully, the plan's fallback (a Docker Postgres test that's skipped when Docker isn't available) is applied and noted

**Verification:** `pnpm test --run tests/settings-discovery.test.ts`; standard checks

**Dependencies:** None

**Files:** `server/lib/settings/discovery.ts`, `tests/settings-discovery.test.ts`

**Scope:** S

---

## Task 2: `SettingsService` part 1

**Description:**
- **Proto:** `proto/settings.proto` defines all six RPCs.
- **Service:** `server/services/settings-service.ts` implements:
  - `requireSettingsMode()`, which raises `FailedPrecondition` outside settings mode;
  - `ListServers`, with the in-memory discovery status;
  - `SaveServer` (`upsertServer`, then discovery, then `setServerDatabases`; a failed discovery still saves and returns the error);
  - `DeleteServer`;
  - error mapping (`SettingsValidationError` → `InvalidArgument` with the field, not found → `NotFound`);
  - clearing the connection and schema caches.
- **Store:** `getServerConnectionDetails(id)` in `store.ts`.
- **Registration:** in `server/connect.ts`.

**Acceptance criteria:**
- [ ] Each RPC returns `FailedPrecondition` in TOML mode
- [ ] `SaveServer` against PGlite persists the server and its discovered databases; against an unreachable port it persists the server with no databases and returns a plain error; validation errors come back as `InvalidArgument` naming the field
- [ ] `DeleteServer` removes the server's connections; save and delete clear both caches for the affected IDs; no response contains a password

**Verification:** `pnpm gen`; `pnpm test --run tests/settings-service.test.ts`; standard checks

**Dependencies:** Task 1

**Files:** `proto/settings.proto`, `server/services/settings-service.ts`, `server/connect.ts`, `server/lib/settings/store.ts`, `tests/settings-service.test.ts`

**Scope:** M

---

## Task 3: `SettingsService` part 2 and routing

**Description:**
- **`TestServer`:** with `id` and no password, it uses the stored password.
- **`RefreshServerDatabases`:** replaces the list on success, keeps it on failure,
  records the status, clears caches.
- **`ImportToml`:** returns the report and doesn't run discovery.
- **Routing:** the SPA fallback skips `/settings.v1.`, and the Vite proxy gets
  `/settings.v1.SettingsService`.

**Acceptance criteria:**
- [ ] `TestServer` returns the version and databases without saving; with `id` and no password it uses the stored one
- [ ] `RefreshServerDatabases` failure keeps the previous list and sets `last_error`; success sets `last_refreshed_at`
- [ ] `ImportToml` returns the report, and no discovery call happens; `curl` against the built server in settings mode reaches every RPC

**Verification:** `pnpm test --run tests/settings-service.test.ts`; build, then `curl` each RPC; standard checks

**Dependencies:** Task 2

**Files:** `server/services/settings-service.ts`, `tests/settings-service.test.ts`, `server/index.ts`, `vite.config.ts`

**Scope:** M

---

## Task 4: Server fields on connections

**Description:**
- `ConnectionConfig` gains `server_id?` and `server_name?`; `buildSettingsConfig` sets
  them.
- `Connection` in `proto/connection.proto` gains `server_id = 14` and
  `server_name = 15`; `connection-service.ts` maps them.

**Acceptance criteria:**
- [ ] In settings mode, `ListConnections` returns `server_id` and `server_name` for every database
- [ ] In TOML mode both are empty; existing suites and `pnpm test:api` pass

**Verification:** `pnpm gen`; `pnpm test --run tests/settings-build-config.test.ts`; full suite; `pnpm build && pnpm test:api`; standard checks

**Dependencies:** Task 2

**Files:** `server/lib/config.ts`, `server/lib/settings/build-config.ts`, `proto/connection.proto`, `server/services/connection-service.ts`, `tests/settings-build-config.test.ts`

**Scope:** S

---

## Checkpoint A: Backend
- [ ] All Checkpoint A items in `plan.md`

---

## Task 5: Grouped connection picker

**Description:** `src/lib/server-grouping.ts`:
- `groupConnectionsByServer(connections)`: servers in name order, databases in name
  order, ungrouped (TOML) connections as today.
- `shouldAutoRefresh(serverId, status, requestedThisSession)`: the pure decision behind
  auto-refresh.

`ConnectionSwitcher.tsx` renders a heading per server and only the database name under
it.

**Acceptance criteria:**
- [ ] Unit tests cover grouping order, mixed and ungrouped input, and every `shouldAutoRefresh` case
- [ ] In settings mode the picker shows server headings; in TOML mode it renders exactly as before (checked in headless Chrome)

**Verification:** `pnpm test --run tests/server-grouping.test.ts`; standard checks; headless-Chrome check in both modes

**Dependencies:** Task 4

**Files:** `src/lib/server-grouping.ts`, `tests/server-grouping.test.ts`, `src/components/ConnectionSwitcher.tsx`

**Scope:** S

---

## Task 6: Settings plumbing and the `/settings` page

**Description:**
- `settingsClient` in `connect-client.ts`.
- `mode` in `useSetting()`.
- TanStack Query hooks in `src/hooks/useSettings.ts`: servers list, test, save, delete,
  refresh, import. Every change invalidates the servers list and the connections list.
- A `/settings` route in `App.tsx`.
- `src/pages/Settings.tsx`: in settings mode, a read-only servers list (name,
  `host:port`, user, database count, discovery status); in other modes, the "managed by
  pgconsole.toml" message.

**Acceptance criteria:**
- [ ] `/settings` lists saved servers with their status in settings mode
- [ ] In TOML mode it shows the "managed by pgconsole.toml" message and makes no settings RPC calls
- [ ] `npx tsc -b` passes

**Verification:** standard checks; headless-Chrome screenshot of `/settings` in both modes

**Dependencies:** Task 3

**Files:** `src/lib/connect-client.ts`, `src/hooks/useSetting.ts`, `src/hooks/useSettings.ts`, `src/pages/Settings.tsx`, `src/App.tsx`

**Scope:** M

---

## Task 7: Server dialog, delete, refresh, header button

**Description:**
- **`ServerDialog`:** add and edit. Fields per the spec; Name defaults to Host. When
  editing, the password shows "Unchanged" with a "Clear saved password" link. **Test**
  shows the version and databases, or the error. **Save** closes and shows a toast;
  validation errors mark their field.
- **`ServersSection`:** wraps the list with Add, Edit, Refresh and Delete (the delete
  confirmation names the server and its database count).
- **Header:** a Settings button, settings mode only.

**Acceptance criteria:**
- [ ] Adding a server against Docker Postgres puts its databases into the grouped picker without a reload; editing, refreshing and deleting do the same
- [ ] A wrong password or a stopped server shows a plain error in Test and on Save, and Save still keeps the server
- [ ] The Settings button appears only in settings mode

**Verification:** standard checks; headless-Chrome flow against Docker Postgres with screenshots

**Dependencies:** Tasks 5, 6

**Files:** `src/components/settings/ServerDialog.tsx`, `src/components/settings/ServersSection.tsx`, `src/pages/Settings.tsx`, `src/components/Header.tsx`

**Scope:** M

---

## Task 8: TOML import, first-run screen, auto-refresh

**Description:**
- **`ImportTomlDialog`:** a file input; the browser reads the text and calls
  `ImportToml`; a report view shows the counts and each skipped section with its reason.
- **First-run screen:** in settings mode with no connections, the editor route shows
  "No servers yet" with an **Add server** button that opens the dialog.
- **`useServerAutoRefresh`:** calls `RefreshServerDatabases` for the selected database's
  server when `shouldAutoRefresh` says so, at most once per server per session.

**Acceptance criteria:**
- [ ] Importing `tests/pgconsole.test.toml` shows the report and the imported server appears
- [ ] A fresh data dir shows the first-run screen, and Add server works from it
- [ ] With three servers, app load refreshes only the selected server; switching to a database on another server refreshes that one once; switching back refreshes nothing (counted from network requests in headless Chrome)

**Verification:** standard checks; headless-Chrome flow with request counting and screenshots

**Dependencies:** Task 7

**Files:** `src/components/settings/ImportTomlDialog.tsx`, `src/components/settings/EmptyState.tsx`, `src/hooks/useServerAutoRefresh.ts`, `src/App.tsx`, `src/pages/Settings.tsx`

**Scope:** M

---

## Checkpoint B: End to end
- [ ] All Checkpoint B items in `plan.md`
- [ ] **Human review before Checkpoint C**

---

## Checkpoint C: Complete
- [ ] All Checkpoint C items in `plan.md`
