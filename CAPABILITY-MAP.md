# Capability Map: pgconsole Desktop

Fork: https://github.com/Dhruv-2911/pgconsole (upstream: pgplex/pgconsole)

Goal: a pgAdmin-style desktop application. Servers and AI providers are configured in
a settings UI instead of `pgconsole.toml`, and it ships as an installable Windows
`.exe` (later a Linux `.deb`) attached to GitHub Releases.

| Module id | Responsibility | Depends on |
|---|---|---|
| `settings-store` | Local, file-backed store for servers and AI providers with encrypted secrets; "settings mode" in which the app runs with no TOML, auth/IAM off, and config derived from the store | — |
| `server-connections` | Settings UI + RPCs to add/edit/test/delete a server (host, port, username, password, SSL); discover the databases the login can connect to; server and database dropdowns in the header | `settings-store` |
| `ai-provider-settings` | Settings UI + RPCs for AI providers: vendor dropdown, API key, one OpenAI-compatible slot with endpoint; live model list per provider, typeable for OpenAI-compatible | `settings-store` |
| `desktop-shell` | Native Electron application like NexQ: own window, taskbar/Start-menu icon, native menus, single instance, data under the OS app-data dir, secrets via `safeStorage`. The backend runs inside the app and is never exposed as a browser URL. | `settings-store` (injects the secret cipher and data dir) |
| `release-windows` | Tag push (`v*`) builds a Windows NSIS installer `.exe` with electron-builder and attaches it to the GitHub Release | `desktop-shell` |
| `release-linux` (phase 2) | Same workflow also builds and attaches a `.deb` | `release-windows` |
| `release-autoupdate` (phase 3) | In-app update from GitHub Releases (electron-updater) | `release-windows` |
| `connection-transfer` | Export servers to a file and import them back, Navicat-style; passwords optional and protected by a passphrase chosen at export (OS encryption is machine-bound) | `server-connections` |
| `data-export` | Right-click a table to export all of it (read server-side, not limited to the loaded grid rows); add Excel (`.xlsx`) and SQL `INSERT` to the existing CSV / TSV / JSON / Markdown formats | — |
| `data-import` | Import wizard: CSV, TSV, Excel or JSON into a new or existing table; column mapping; append, replace, or update-existing-rows (upsert) modes; loads in batches in one transaction (spec decision 1: not `COPY`) | `data-export` (shared file-format layer) |
| `sql-files` | Open, save and run `.sql` files from the editor; dump a schema or database as SQL (structure and data) | `desktop-shell` (native file dialogs; may bundle `pg_dump`) |
| `result-paging` | Large query results stay in the backend; the grid fetches the page it shows, with sort, filter and Export over the whole result (pgAdmin-style), so the first rows show as soon as the query finishes | — (builds on the ExecuteSQL speed fix) |
| `data-migration` | Copy schemas' tables, with structure and data, to another server, database, or schema in the same database (Navicat Data Transfer–style): source/target pickers, table checkboxes with Select All/Deselect All, actions for existing tables, one target transaction, progress and cancel | `data-import`, `data-export`, `server-connections` |

Build order (proposed):
- **Phase 1:** `settings-store` → `server-connections`, `ai-provider-settings`, `desktop-shell` (spike early) → `release-windows`
- **Phase 2:** `release-linux`; `connection-transfer`, `data-export` → `data-import` → `sql-files`, `data-migration` (in parallel)
- **Phase 3:** `release-autoupdate`

## Decisions (approved 2026-12-18)

1. **Dual mode.** The settings store is the source in desktop/settings mode; `--config pgconsole.toml` keeps working unchanged for shared-server deployments.
2. **Electron** for the desktop app, electron-builder for installers.
3. **Secrets encrypted by the OS** via Electron `safeStorage` (DPAPI on Windows, libsecret on Linux). No master password.
4. **No login or IAM in settings mode** for now. Auth code stays in the codebase for TOML mode.
5. **Unsigned installer in v1** (SmartScreen warning, as NexQ). Auto-update comes in phase 3.
6. **App name stays `pgconsole`** (installer name, `%APPDATA%\pgconsole`).
7. **One-time import of an existing `pgconsole.toml`** into settings is in scope (`settings-store`).

## Specs

Each module gets a `SPEC-<module-id>.md` next to this file. This table is the index.

| Module id | Spec | Status |
|---|---|---|
| `settings-store` | [SPEC-settings-store.md](SPEC-settings-store.md) | Implemented 2026-12-18 on `feat/desktop-settings` (624 tests pass); pushed, review pending |
| `server-connections` | [SPEC-server-connections.md](SPEC-server-connections.md) | Implemented 2026-12-18 on `feat/desktop-settings` (675 tests pass); pushed |
| `ai-provider-settings` | [SPEC-ai-provider-settings.md](SPEC-ai-provider-settings.md) | Implemented 2026-12-21 on `feat/desktop-settings` (727 tests pass); pushed |
| `desktop-shell` | [SPEC-desktop-shell.md](SPEC-desktop-shell.md) | Implemented 2026-12-21 on `feat/desktop-settings` (795 tests pass); pushed |
| `release-windows` | [SPEC-release-windows.md](SPEC-release-windows.md) | Implemented 2026-12-21 on `feat/desktop-settings` (805 tests pass on Linux and on Windows); tag `v0.1.0` made a draft release; publishing pending. `v0.4.1` (2026-12-22): the installer grants ALL APPLICATION PACKAGES read access to its folder, so pgconsole opens on PCs whose `AppData\Local\Programs` has an AppContainer entry (0.4.0 didn't open on yours); the Windows job installs under such a folder (run 51025347384) |
| `release-linux` | [SPEC-release-linux.md](SPEC-release-linux.md) | Implemented 2026-12-21 on `feat/desktop-settings`; `v0.2.0` released with the `.deb` and the Windows installer; your desktop check not reported |
| `release-autoupdate` | [SPEC-release-autoupdate.md](SPEC-release-autoupdate.md) | Implemented 2026-12-21 on `feat/desktop-settings` (moved ahead of `data-export` at your request); the CI update test installs 0.3.1 over 0.3.0 on Windows and Linux (run 50802182324); `v0.3.0` released, and the published release checks as the latest version from an installed 0.3.0. First real-desktop update (0.4.0 → 0.4.1 on your Ubuntu) worked on the second try: GNOME on Xorg once dismissed the password request unseen; Try Again for that (decision 9) ships with `data-import` |
| `connection-transfer` | [SPEC-connection-transfer.md](SPEC-connection-transfer.md) | Implemented 2026-12-21 on `feat/desktop-settings` (834 tests; smoke 19/19 on Linux and Windows); released in `v0.3.0`; your review not reported |
| `data-export` | [SPEC-data-export.md](SPEC-data-export.md) | Implemented 2026-12-22 on `feat/desktop-settings` (whole tables and query results to file in the desktop app; Excel in the grid); CI run 50993564626 green on Windows and Linux, with LibreOffice opening the Excel export; empty text in CSV/TSV written as `""` like `COPY` (decision 8, at your review); approved 2026-12-22; tag `v0.4.0` run 51006563265 green (smoke 23/23, update 7/7 on both; `check-deb.sh` on all three images), draft release checked, waiting for you to publish it |
| `data-import` | [SPEC-data-import.md](SPEC-data-import.md) | Spec approved 2026-12-22 (batched `INSERT`, three modes, new tables, `saxes` for Excel, formula guard removed on import); plan approved 2026-12-22 (9 tasks). Implemented 2026-12-22 on `feat/desktop-settings` (Import… on a table, Import into New Table… on the Tables heading; CSV, TSV, Excel, JSON; JSON limit 50 MB after the scale test); CI run 51057656443 green on Windows and Linux (smoke 25/25 and 26/26, the Linux one importing a workbook LibreOffice saved; update 7/7 on both); reviewed 2026-12-22 with one fix (a failed import's notice covered the next dialog's Import button; the dialog now shows its message, cee1c1d); tag `v0.5.0` (with Try Again) run 51062587024 green, draft release checked (SHA-256s, `latest*.yml` SHA-512 and sizes); published 2026-12-22 (re-published 13:33 UTC after an edit of mine had turned it back into a draft) |
| `sql-files` | [SPEC-sql-files.md](SPEC-sql-files.md) | Spec approved 2026-12-23 (tabs tied to files; Run SQL File with `pg_dump` plain output and both run modes; dumps by `pg_dump`, 19 bundled on Windows; the four open questions accepted as proposed); plan approved 2026-12-23 (18 tasks, [tasks/sql-files-plan.md](tasks/sql-files-plan.md)); built, all 18 tasks; packaged check 16/16, smoke 30/30 locally; Task 19: a `SET` of a setting the server doesn't have (a newer `pg_dump`'s `transaction_timeout` on an older server) is skipped and reported (decision 9) |
| `result-paging` | [SPEC-result-paging.md](SPEC-result-paging.md) | Approved 2026-12-23 ("just make it fast like pgAdmin": the backend keeps results over 10,000 rows; pages of 10,000 fetched as shown; sort, filter and Export over the whole result; 1 GB / 1 hour limits); plan: [tasks/result-paging-plan.md](tasks/result-paging-plan.md); done: first page 3.3 s, page change 0.15 s, sort and filter under 1 s, window heap 34 MB after two 2M-row runs |
| `data-migration` | [SPEC-data-migration.md](SPEC-data-migration.md) | Spec approved 2026-12-23 (1A tables from our own DDL, 2A one target transaction, 3A Skip existing tables, 4A Tools menu and Tables heading, 5A `read` + `export` on the source; browser version too); plan approved 2026-12-23 (12 tasks, [tasks/data-migration-plan.md](tasks/data-migration-plan.md)); built, all 12 tasks; packaged check 6/6 (same database, another server, Tools menu), smoke 30/30 locally |
