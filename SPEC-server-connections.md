# Spec: server-connections

Module of [CAPABILITY-MAP.md](CAPABILITY-MAP.md). Depends on `settings-store` (done).
Status: **Approved 2026-12-18.**

## Objective

Let a user register a Postgres **server** once (host, port, username, password) and
get every database that login can connect to, the way pgAdmin does. No TOML editing.
This module adds the Settings page, the server form, database discovery, and the
grouping of databases by server in the UI. It builds on the `settings-store` API
(`upsertServer`, `setServerDatabases`, `importFromToml`, …).

### User stories

1. In settings mode, I open **Settings → Servers**, click **Add server**, enter host,
   port, username and password, click **Test**, and see the server version and the
   databases I'll get. I click **Save**, and the server appears in the header's **Server**
   dropdown, with those databases in its **Database** dropdown.
2. A database is created or dropped on the server. I click **Refresh databases** on
   that server, and the list updates.
3. I edit a server (new password, new host) or delete it, and the connection picker
   reflects the change right away.
4. I already have a `pgconsole.toml`. I click **Import from pgconsole.toml**, pick the
   file, and get a summary of what was imported and what was skipped.
5. On first start with no servers, the app tells me to add one and links to Settings,
   instead of showing an empty editor.

## Scope

**In:**
- `settings.v1.SettingsService` with the server RPCs and TOML import.
- Database discovery: on test, save and refresh, and automatically the first time the
  user opens a database on a server (one server at a time, never all at once).
- In-memory discovery status per server.
- Clearing the connection and schema caches when a server changes.
- Server and database dropdowns in the header (one server's databases at a time).
- The `/settings` page with its Servers section, add/edit dialog, delete
  confirmation, TOML import, and the first-run empty state.
- `mode` in the frontend's `useSetting()`.
- The settings link in the header (settings mode only).

**Out:**
- AI provider settings (`ai-provider-settings`; it adds its own section and RPCs to the
  same page and service).
- Electron and native file dialogs (`desktop-shell`).
- Exporting and importing connections (`connection-transfer`).
- Per-connection timeouts and labels in settings mode.
- Anything in TOML or demo mode beyond hiding the settings UI.

## Design

### RPCs: `proto/settings.proto` → `settings.v1.SettingsService`

| RPC | Request | Response | Notes |
|---|---|---|---|
| `ListServers` | — | `servers[]` | `ServerView` fields plus discovery status (`last_refreshed_at`, `last_error`). Never a password. |
| `TestServer` | server fields, optional `id` | `ok`, `version`, `databases[]`, `error` | Connects to the maintenance database and runs discovery **without saving**. With `id` and no password, it uses the stored password, so "Test" works while editing. |
| `SaveServer` | server fields, optional `id` | `server`, `discovery { ok, database_count, error }` | Saves first, then discovers. A failed discovery still keeps the saved server and returns the error. |
| `DeleteServer` | `id` | — | |
| `RefreshServerDatabases` | `id` | `databases[]`, `error` | A failed refresh keeps the last list. |
| `ImportToml` | `content` (file text) | `TomlImportReport` | Does **not** run discovery. Imported servers start with the databases listed in the TOML and are refreshed the first time the user opens one of them. |

- **Password field** is `optional string password`. Absent keeps the stored password,
  `""` clears it, any other value replaces it. This maps directly onto the store's
  rules, with no extra "clear" flag.
- **Settings mode only.** In TOML or demo mode every RPC fails with
  `Code.FailedPrecondition` ("Settings are managed by pgconsole.toml").
- **Errors:** `SettingsValidationError` becomes `Code.InvalidArgument`, and the
  offending `field` is passed along so the form can highlight it. "not found" becomes
  `Code.NotFound`.
- **Routing:** the Vite proxy gets `/settings.v1.SettingsService`, and the SPA
  fallback in `server/index.ts` skips `/settings.v1.`.

### RPC: `connection.v1.ConnectionService.ListServerDatabases` (added 2026-12-23)

| RPC | Request | Response | Notes |
|---|---|---|---|
| `ListServerDatabases` | `server_id` | `connections[]`, `error` | One saved server's databases, as `Connection` messages filtered by IAM like `ListConnections`, for the header's Database dropdown. The first call for a server since launch discovers its databases (contacting only that server); later calls return the saved list. `error` is the server's last discovery error, empty when it worked. `FailedPrecondition` outside settings mode, `NotFound` for an unknown server. |

- `ListConnections` is unchanged: it reads the saved lists of every server from
  `settings.json` and contacts no Postgres server. The app checks a `connectionId` from
  the URL against it, so links keep working.
- The discovery status and refresh live in `server/lib/settings/refresh.ts`, shared by
  both services, so a Save, Refresh or `ListServerDatabases` call counts for the other.

### Database discovery (`server/lib/settings/discovery.ts`)

```sql
SELECT datname FROM pg_database
WHERE datallowconn AND NOT datistemplate
  AND has_database_privilege(current_user, datname, 'CONNECT')
ORDER BY datname
```

- **It runs against the server's maintenance database** (default `postgres`) through
  the existing `withConnection()`, with the existing 10-second connect timeout and a
  10-second `statement_timeout`. It also reads `SHOW server_version` for the Test
  result.
- **Filter:** only databases the login can actually `CONNECT` to (approved earlier).
  Templates and databases that refuse connections are left out.
- **When it runs (one server at a time, never all at once):**
  - on `TestServer` (without saving), after `SaveServer`, and on `RefreshServerDatabases`;
  - automatically, like Navicat, the first time since launch that the user chooses the
    server in the header's **Server** dropdown (or the app opens with one of its
    databases). The **Database** dropdown asks `ListServerDatabases` for that one server,
    and the backend discovers it only if it hasn't tried since launch; otherwise it
    returns the saved list. A failed attempt isn't retried on its own. After that, only
    **Refresh databases** (in the Database dropdown or on the Settings page) discovers
    again.
  - There is no startup sweep, and importing a TOML file doesn't trigger discovery, so
    many saved servers never mean many simultaneous connections.
- **Results:**
  - On success, `setServerDatabases()` replaces the list, so dropped databases
    disappear.
  - On failure, the persisted list is kept (the server is offline, not empty) and the
    error is recorded.
- **Discovery status** (`last_refreshed_at`, `last_error`) is kept in memory only and
  starts empty on each launch.
- **Error messages** say what went wrong in plain words: authentication failed, host
  unreachable or timed out, maintenance database doesn't exist or refuses this login,
  SSL required. They never include the password.
  - For "connection refused" or a timeout, the message adds what to check on the
    database machine: Postgres listening on that address (`listen_addresses`),
    `pg_hba.conf` allowing this computer, and the firewall allowing port 5432. These
    are the usual blockers when connecting to Postgres on another machine on the local
    network.

### Cache invalidation

When a server is saved or deleted, call `clearConnectionCache(id)` and
`clearSchemaCache(id)` for each of its connection IDs. Otherwise a host change would
keep showing the old server's version and the AI assistant's old schema. A refresh
doesn't change the host or login, so it clears only the IDs of databases that
disappeared; the open database keeps its cached version, which the AI features need.

### Server and database dropdowns in the UI

- **`ConnectionConfig`** gains optional `server_id` and `server_name`.
  `buildSettingsConfig` sets them; this is a two-line change to a `settings-store`
  file. TOML connections leave them empty.
- **`proto/connection.proto` `Connection`** gains `server_id = 14` and
  `server_name = 15`.
- **The header** (`ConnectionSwitcher.tsx`, decided 2026-12-23) has two dropdowns in
  settings mode:
  - **Server** lists the servers that have a database the user can open (grouped from
    `ListConnections` by `groupConnectionsByServer()`, a pure function in `src/lib/`),
    each with `username@host:port`.
  - **Database** lists only that server's databases, from `ListServerDatabases`, and
    never another server's. It also has **Ping** and **Refresh databases**. When the
    server can't be reached it shows why (the discovery error, in red) above its last
    known databases, which stay selectable.
  - Choosing another server opens its Database dropdown; the open database changes only
    when a database is picked. Closing the dropdown without a pick goes back to the open
    database's server. The URL's `connectionId` (`<server id>/<database>`) is unchanged.
  - The Database trigger keeps the health warning of the open database, and its tooltip
    shows `username@host:port/database`.
- **TOML mode** keeps its single list (name, `username@host:port/database`, labels,
  permissions): its connections have no server, so there is nothing to split.
- **Ping** tests only the databases listed in the Database dropdown in settings mode, so
  one click never contacts every saved server (decided 2026-12-18). TOML connections have
  no server, so TOML mode still tests all of them.

### Frontend

- **`useSetting()`** returns `mode`. The header shows a **Settings** (gear) button only
  in settings mode.
- **Route `/settings`.** In settings mode it shows a **Servers** section (the AI
  section arrives with `ai-provider-settings`). In other modes it shows "Settings are
  managed by pgconsole.toml".
- **Servers list:** name, `host:port`, username, database count, and discovery status
  ("12 databases · refreshed 2 min ago", or the last error in red). Actions: **Edit**,
  **Refresh databases**, **Delete** (with a confirmation that names the server and how
  many databases go with it).
- **Add/Edit dialog:**
  - Fields: Name, Host, Port (5432), Username, Password, Maintenance database
    (`postgres`), SSL mode (disable / prefer / require / verify-full), Color
    (optional).
  - Name defaults to `host` if left empty.
  - When editing, the password field is empty with the placeholder "Unchanged"; a
    "Clear saved password" link sends `""`.
  - **Test** shows the version and the database list, or the error.
  - **Save** closes the dialog on success and shows the discovery result as a toast.
  - Validation errors mark the matching field.
- **Import from pgconsole.toml:** a file input (`.toml`). The browser reads the text
  and sends it to `ImportToml`; a dialog shows the report (servers created or merged,
  databases added, providers imported, and each skipped section with its reason).
- **First-run empty state:** settings mode with zero connections shows "No servers
  yet" with an **Add server** button that opens the dialog. TOML mode keeps its
  current behavior.
- **After any change,** invalidate the connections query so the picker updates
  without a reload.
- **Built from existing components** in `src/components/ui/` (dialog, alert-dialog,
  input, number-field, select, button, toast, table or card). No new UI library.

## Tech Stack

The existing stack: React 19, TanStack Query, `@base-ui/react` components, Tailwind
4, ConnectRPC (protobuf-es v1, proto3 `optional`), postgres.js. **No new
dependencies.**

## Commands

```bash
pnpm gen                    # after adding proto/settings.proto and the Connection fields
pnpm test --run tests/settings-discovery.test.ts tests/settings-service.test.ts tests/server-grouping.test.ts
pnpm test --run             # full suite
npx tsc -b                  # covers src/ (the frontend changes)
# strict server check on touched files, same as settings-store (see tasks/todo.md)
pnpm exec eslint <touched files>
pnpm build && pnpm test:api # TOML-mode regression
pnpm dev:settings           # manual UI checks at http://localhost:5173

# Real Postgres for manual checks: several databases and a restricted login
docker run --rm -d --name pgc-test -e POSTGRES_PASSWORD=pw -p 55432:5432 postgres:17
```

## Project Structure

```
proto/settings.proto                     SettingsService (new)
proto/connection.proto                   + server_id, server_name on Connection
server/lib/settings/discovery.ts         discoverDatabases(), testServer(), plain error messages
server/services/settings-service.ts      RPC handlers, settings-mode guard, cache clearing
server/connect.ts                        register SettingsService
server/index.ts                          SPA fallback skips /settings.v1.
server/lib/config.ts                     + server_id?, server_name? on ConnectionConfig
server/lib/settings/build-config.ts      set server_id / server_name
server/services/connection-service.ts    map server_id / server_name; ListServerDatabases
vite.config.ts                           proxy /settings.v1.SettingsService
src/hooks/useSetting.ts                  + mode
src/hooks/useSettings*.ts                TanStack Query hooks for SettingsService
server/lib/settings/refresh.ts           refreshServerDatabases(), in-memory discovery status (shared)
src/lib/server-grouping.ts               groupConnectionsByServer() (pure)
src/hooks/useQuery.ts                    useServerDatabases(): the Database dropdown's list
src/pages/Settings.tsx                   /settings page
src/components/settings/*                ServersSection, ServerDialog, ImportTomlDialog, EmptyState
src/components/ConnectionSwitcher.tsx    Server and Database dropdowns (TOML: single list)
src/components/Header.tsx                Settings button
src/App.tsx                              /settings route, first-run empty state
tests/settings-discovery.test.ts
tests/settings-service.test.ts
tests/server-grouping.test.ts
tests/server-databases.test.ts
```

## Code Style

Follow the existing service handlers (`server/services/connection-service.ts`):
`ServiceImpl`, `ConnectError` with `Code`, double quotes in that file's imports. New
code under `server/lib/settings/` follows the settings-store style: no semicolons,
single quotes. Frontend follows the existing components: functional React, hooks,
Tailwind classes, and `src/components/ui/` primitives.

```ts
export const settingsServiceHandlers: ServiceImpl<typeof SettingsService> = {
  async saveServer(req) {
    requireSettingsMode()
    const server = await toConnectErrors(() => upsertServer(serverInputFrom(req)))
    clearServerCaches(server.id)
    const discovery = await refreshServerDatabases(server.id)
    return { server: toServerMessage(server), discovery }
  },
}
```

## Testing Strategy

- **Discovery (integration):** run against a real Postgres-protocol server, the
  in-process PGlite that demo mode already uses (`startDemoDatabase()`). Check that:
  - discovery returns `postgres` and leaves out templates;
  - `TestServer` reports a version;
  - a wrong port gives a "host unreachable" error.
- **Service handlers:**
  - Every RPC fails with `FailedPrecondition` outside settings mode.
  - `SaveServer` persists, then discovers, and clears caches.
  - `SaveServer` with failed discovery still saves and returns the error.
  - `RefreshServerDatabases` failure keeps the old list.
  - `DeleteServer` removes the connections.
  - `ImportToml` returns the report.
  - Validation errors become `InvalidArgument` with the field.
  - `TestServer` with `id` and no password uses the stored password.
  - No response ever contains a password.
- **Grouping (unit):** `groupConnectionsByServer()` groups and orders; TOML connections
  stay ungrouped.
- **`ListServerDatabases` (integration, PGlite and fake servers):**
  - `FailedPrecondition` outside settings mode, `NotFound` for an unknown server.
  - The first call discovers and returns the same connections `ListConnections` lists
    for that server; later calls return the saved list without discovering.
  - Only the requested server is contacted.
  - An unreachable server keeps its saved list and returns a plain error.
  - A failed server isn't retried on its own; `RefreshServerDatabases` is, and a success
    clears the error.
- **Regression:** the full vitest suite and `pnpm test:api` pass; TOML mode shows no
  settings button and an ungrouped picker.
- **Manual (browser, `pnpm dev:settings`, Postgres 17 in Docker):**
  - Three databases plus one with `CONNECT` revoked from the test login: discovery
    lists exactly the three.
  - Wrong password and a stopped container: clear errors, and the server is still
    saved.
  - Add, edit, refresh and delete, all reflected in the picker without a reload.
  - TOML import of `tests/pgconsole.test.toml`.
  - First-run empty state.
  - With several saved servers, starting the app discovers only the open database's
    server (one `ListServerDatabases` request, one connection to its maintenance
    database). Choosing a second server in the Server dropdown lists only its databases
    and discovers only it; choosing the first again contacts nothing.
  - A stopped server shows its error in the Database dropdown, above its last known
    databases.
  - Optional: a Postgres server on another machine on the local network (for example an
    Ubuntu laptop by its IPv4 address) with SSL mode `prefer`.

## Boundaries

- **Always:**
  - Go through the `settings-store` API for all persistence.
  - Clear caches when a server changes.
  - Never put a password in a response, log or error message.
  - Run the targeted tests, type checks and touched-file lint before each commit.
- **Ask first:**
  - Adding a dependency (for example, a UI tree library).
  - Changing TOML-mode behavior or the look of the TOML-mode picker.
  - Changing `settings.json` format.
  - Supporting SSL certificate files (see Decisions).
- **Never:**
  - Expose the settings RPCs in TOML or demo mode.
  - Block startup on discovery.
  - Drop a server's saved database list because discovery failed.

## Success Criteria

1. In settings mode, a user can add a server from Settings. Test shows the version
   and the discoverable databases, and Save makes them appear in the header's Server
   and Database dropdowns without a reload.
2. Discovery lists exactly the databases the login can `CONNECT` to: no templates, no
   databases with `datallowconn = false`, no revoked `CONNECT`. Verified on PGlite
   (automated) and on Postgres 17 (manual).
3. Refresh adds new and removes dropped databases. A failed refresh keeps the list and
   shows the error.
4. Edit (including a password change and a host change) and Delete take effect
   immediately. A host change clears the connection and schema caches for that
   server's connections.
5. Save with an unreachable server or a wrong password still saves the server and
   shows a plain error that contains no password.
6. Discovery never runs for all servers at once. There is no startup sweep. A server
   refreshes automatically at most once per session, when the user first opens one of
   its databases; otherwise only through Test, Save or Refresh. An offline server keeps
   its last database list.
7. TOML import from the Settings page shows the report. Imported servers list the
   databases from the TOML file until their first refresh.
8. Settings mode with no servers shows the first-run empty state with Add server.
9. In TOML and demo mode, the settings RPCs return `FailedPrecondition`, the header has
   no Settings button, and the picker is unchanged. `pnpm test:api` passes.
10. No RPC response or log line contains a stored password (checked in service tests).
11. `npx tsc -b`, `pnpm build`, the full vitest suite, the strict type check on touched
    server files, and touched-file lint all pass.

## Decisions (2026-12-18)

1. **Server → databases view:** group the header connection picker by server; manage
   servers on the Settings page. No left-sidebar tree. (Superseded 2026-12-23 by
   decision 4.)
2. **SSL:** SSL mode only (disable / prefer / require / verify-full). No certificate
   files in v1.
3. **Discovery load:** no startup sweep. Like Navicat, a server is refreshed only when
   the user opens one of its databases (at most once per session automatically), or
   on Test, Save and Refresh.

## Decisions (2026-12-23)

4. **Two dropdowns:** the header has a Server dropdown and a Database dropdown; the
   Database dropdown lists only the chosen server's databases, from
   `ListServerDatabases`, which discovers a server at most once per launch on its own.
   This replaces the frontend's auto-refresh (`useServerAutoRefresh`). TOML mode keeps
   its single list.
