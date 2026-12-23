# Implementation Plan: data-migration

Active module: `data-migration` ([SPEC-data-migration.md](../SPEC-data-migration.md), approved
2026-12-23). Index: [CAPABILITY-MAP.md](../CAPABILITY-MAP.md). Previous module:
[done/data-import-plan.md](done/data-import-plan.md).
Detailed tasks: [data-migration-todo.md](data-migration-todo.md). Archive both files to `tasks/done/` when the module is done.

Status: **Approved 2026-12-23** (your "Go ahead"): the open questions' proposals are adopted.
Task 1 landed as 67c7f56 (with `tests/pg-cluster.ts`, shared with `sql-files`). One commit per task on `feat/desktop-settings`.
Pushes are CI dry runs. Tagging and releasing are your call after the review and are not
tasks here.

## Overview

1. **Structure first, on real catalogs:**
   - the import's batch pieces are exported for reuse (one small change; `sql-files` needs
     it too);
   - a catalog reader for the source's tables, columns, constraints, indexes, sequences,
     enums and domains;
   - a pure DDL builder;
   - round trips on PGlite and on scratch 16 and 19 clusters, both ways, checked against
     `pg_dump --schema-only`.
2. **The plan:** for each table, its action, the foreign keys made or skipped, the load
   order, problems and warnings, and the objects not copied. This drives Review, and the
   run plans again.
3. **The run:**
   - the source in one `REPEATABLE READ READ ONLY` transaction; the target in one
     transaction, a savepoint per table and per foreign key;
   - rows stream from a cursor, the next batch read while the current one inserts;
   - existing-table actions, Continue on error, and cancel (including during an index
     build);
   - a scale test.
4. **The RPCs:**
   - `ListMigrationTables`, `PlanMigration` and `MigrateData` (streaming);
   - permissions checked on both connections before anything runs;
   - `data.migrate` recorded on both connections.
5. **The UI:**
   - **Data Migration…** on the **Tables** heading opens the three-step dialog (browser
     version and desktop app);
   - Review, then the progress notice with Cancel, the completion notice and Details;
   - **Tools → Data Migration…** in the desktop app.
6. **Smoke test, docs and dry runs:**
   - the packaged app copies the smoke schema into a new schema, and the rows match;
   - docs updated;
   - dry runs until both systems are green.

## Architecture Decisions

- **Modules as the spec lays them out:**
  - `server/lib/migration/catalog.ts` reads, inside the caller's transaction;
  - `ddl.ts` is pure (catalog objects in, SQL text out);
  - `plan.ts` is pure (both catalogs and the request in, a plan out);
  - `run.ts` owns the connections, transactions, copy, cancel and progress.
- **Catalog reads:**
  - The source is read schema by schema, with `SET LOCAL search_path` set to that schema.
    Names in the schema then come out unqualified, and names in other schemas come out
    qualified.
  - The pieces come from Postgres: `format_type`, `pg_get_expr`,
    `pg_get_constraintdef(oid, true)` for checks, keys and exclusion constraints, and
    `pg_get_indexdef(oid, 0, true)` for other indexes.
  - Enum labels and comments come quoted by the source's `quote_literal`. So `ddl.ts` only
    puts Postgres-built text and identifiers quoted by one `quoteIdent` together. No SQL
    text is parsed or rewritten to build DDL.
  - Columns that depend on the server version are read by `server_version_num`:
    - `confdelsetcols`: 15+;
    - NOT NULL constraints in `pg_constraint`, with names: 18+;
    - virtual generated columns: 18+;
    - `conenforced`: 18+.
  - The existing code already assumes 12+ (`attgenerated`).
- **Built from catalog fields, so they can be mapped:**
  - foreign keys (as the spec says);
  - column and domain base types that belong to a copied source schema, written as the
    mapped schema plus the type name, `[]` for arrays (open question 5).
- **Literal values:** rows and sequence values go as parameters. `COMMENT ON` and
  `CREATE TYPE … AS ENUM` can't take parameters, so their literals come quoted by Postgres,
  as above.
- **The run (`run.ts`):**
  - **Connections:** two `createClient` connections, one per side, opened for the run and
    always closed.
  - **The source:**
    - `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY`;
    - `SET LOCAL` of `pg_dump`'s settings;
    - `LOCK TABLE ONLY … IN ACCESS SHARE MODE` on the selected tables, before the first
      statement that takes the snapshot, as `pg_dump` does.
  - **The target:** one transaction.
  - **Planning again:** the run plans again inside both transactions, and stops on a
    problem before the target changes.
  - **Same database:** the run compares what both sessions report (`current_database()`,
    `inet_server_addr()`, `inet_server_port()`, `pg_postmaster_start_time()`), not
    connection ids, because two saved servers or TOML connections can reach one database.
- **Read ahead:**
  - The source query is `.raw().cursor(1000)`, with its iterator driven by hand. In
    postgres.js 3.4.8, calling `next()` releases the previous batch, so the connection
    fetches the next one while the current one inserts. That gives at most two source
    batches and one insert batch in memory.
  - Rows go through the import's `inBatches` (1,000 rows or 1 MB) and `insertSql`, with
    target types from the import's `tableColumns`.
  - There is no savepoint per batch (spec). Batch limits are a parameter, smaller in the
    PGlite tests.
- **Cancel:**
  - The signal is checked before each batch and statement.
  - A target statement that is still running gets postgres.js's `.cancel()` (Postgres's
    cancel request).
  - A second later, both clients are ended. The import has the same fallback.
- **Permissions:**
  - **Source:** `read` + `export`, refused by `PlanMigration` and `MigrateData`.
  - **Target:** `write`, plus `ddl` when Structure is on or any table is Drop and recreate
    (the spec's rule, from the request alone).
  - `PlanMigration` reports a missing target permission as a problem, so Start stays off.
    `MigrateData` refuses before anything runs.
  - `ListMigrationTables` needs any permission, as `GetTables` does.
  - The dialog's source pickers list connections with `read` and `export`; its target
    pickers list connections with `write`.
  - Settings mode grants everything.
- **Audit:** `auditMigration` emits one `data.migrate` event per connection when the run
  ends (completed, failed or cancelled). The event has:
  - the role (source or target), and the other side's connection and database;
  - each table's action, rows, outcome and error;
  - the total rows and the outcome.
- **Test databases:**
  - **One PGlite database can't hold a run.** Its socket serves one client at a time and
    queues the next (`PGLiteSocketServer.connectionQueue`).
  - **Two PGlite instances, two servers (PostgreSQL 17 in 0.3.x):** the default suite runs
    on them on every machine.
  - **Scratch clusters from `/usr/lib/postgresql/{16,19}/bin`:** same-database runs,
    16 ↔ 19, `pg_dump` comparisons, concurrent writes and cancel during an index build. A
    test helper starts them (`initdb`, `pg_ctl`, a free port, a temp folder). A suite skips
    a version that isn't installed (open questions 1 and 2).
- **Fidelity without rewriting dump text:**
  - `pg_dump --schema-only` comparisons use copies under the same schema name in another
    database (or server), so the two dumps can be compared as they are.
  - Renamed copies (`app` → `app_copy`) are checked in the catalog: nothing in the copy
    depends on the source schema (`pg_depend`, `pg_constraint`) (open question 12).
- **UI:**
  - one dialog in three steps, built from `src/components/ui/`;
  - pure helpers in `src/lib/migration.ts`, with unit tests: selection state, schema
    mapping, the actions offered in each mode, notice texts;
  - one toast updated in place, as the import's;
  - the target's schema queries invalidated after a run.

## Task List

### Phase 1: Structure
- [ ] Task 1: Share the import's batch pieces (`insertSql`, `tableColumns`)
- [ ] Task 2: Test databases (PGlite pairs, scratch clusters), the fixture, and the catalog reader
- [ ] Task 3: The DDL builder, with round trips on real catalogs

### Checkpoint A: Structure
- [ ] vitest, `tsc -b`, the strict check, touched-file lint
- [ ] The fixture's structure round-trips on PGlite, 16 and 19, and from 16 to 19 and 19 to 16 (the part 16 can hold). Same-name copies give identical `pg_dump --schema-only` output. The copy into `app_copy` depends on nothing in `app`.

### Phase 2: The plan and the run
- [ ] Task 4: The plan: actions, foreign keys, order, problems, warnings, objects not copied
- [ ] Task 5: The run for new tables: two transactions, structure, data with read ahead, keys and indexes, foreign keys, sequence values, progress

### Checkpoint B: First copies
- [ ] vitest, `tsc -b`, the strict check, touched-file lint
- [ ] The all-types table and the fixture copy, with the same `::text` rows and sequence values:
  - between two PGlite servers;
  - into a renamed schema of one 16 database and one 19 database;
  - from 16 to 19 and from 19 to 16.

### Phase 3: The engine's edges
- [ ] Task 6: The run for existing tables, errors, Continue on error and cancel
- [ ] Task 7: Scale test (1,000,000 rows; a 2 GB table)

### Checkpoint C: Engine
- [ ] Full vitest, `tsc -b`, the strict check, touched-file lint
- [ ] Scale:
  - 1,000,000 rows from 16 to 19 in under 30 s;
  - the backend's memory growth under 200 MB, also for the 2 GB table;
  - cancel during an index build ends within about a second;
  - a write to a source table completes during a run.

### Phase 4: RPCs and UI
- [ ] Task 8: `ListMigrationTables`, `PlanMigration`, `MigrateData`; permissions on both sides; `auditMigration`
- [ ] Task 9: The dialog's first two steps, opened by Data Migration… on the Tables heading

### Checkpoint D: RPCs and selection
- [ ] vitest, `pnpm build`, `pnpm test:api`, `tsc -b`, the strict check, touched-file lint
- [ ] The browser version (`node dist/server.mjs --data-dir`, headless Chrome, a scratch cluster):
  - the Tables heading opens the dialog with the database and schema filled in;
  - selection, the filter, the new and exists marks, and the actions work;
  - `PlanMigration` answers.

### Phase 5: Running from the UI
- [ ] Task 10: Review, Start, the progress and completion notices, Details
- [ ] Task 11: Tools → Data Migration… in the desktop app

### Checkpoint E: UI
- [ ] UI checks in the packaged app and the browser version (scratch cluster):
  - a schema copied into a new schema, with Review, progress, completion and Details, and the tree refreshed;
  - a failing run (target unchanged), Continue on error, and Cancel;
  - Tools → Data Migration… from the editor and from Settings.

### Phase 6: Complete
- [ ] Task 12: Smoke check in the packaged app; `.claude/CLAUDE.md`, `docs/`, `CAPABILITY-MAP.md`; dry runs

### Checkpoint F: Complete
- [ ] A dry run is green on both systems, with the new smoke check
- [ ] All 11 spec success criteria checked, with evidence; docs updated; branch pushed
- [ ] **Human review**

## Parallelization

Done in order in one session:
- Task 2 needs Task 1 (`tableColumns`). Task 3 needs Task 2. Task 4 needs Tasks 2 and 3.
- Tasks 5–7 build on each other.
- Task 8 needs the engine. Tasks 9–11 need Task 8, and share the dialog.

Task 1 depends on nothing. It goes first so that the shared change to
`server/lib/import-file.ts` lands before `sql-files` builds on it (below).

## Shared files (with `sql-files`, planned and built in parallel)

Both modules touch these:

| File | data-migration | sql-files | To avoid conflicts |
|---|---|---|---|
| `server/lib/import-file.ts` | Task 1: export `insertSql`, `tableColumns` (`inBatches` already is) | its batch engine, shared with `COPY` data | One commit with the exports both need, landed first (either module). The other module only imports. |
| `proto/query.proto` | Task 8: 3 RPCs + messages | `RunSqlFile`, `DumpToFile` | Each appends its own block at the end of the service and the file; `pnpm gen` after rebasing |
| `server/services/query-service.ts` | Task 8: 3 handlers, imports, `toAuditLogEntry` | 2 handlers | Append handlers at the end of the object; rebase the later one |
| `server/lib/audit.ts` | Task 8: `data.migrate` | `sql.file`, `data.dump` | Separate interfaces; one line each in the `AuditEvent` union |
| `desktop/menu.ts`, `tests/desktop-menu.test.ts` | Task 11: a Tools menu | File menu items | Task 11 comes late; rebase on sql-files' menu commit (the test pins the top-level menu list) |
| `desktop/main.ts`, `desktop/preload.ts`, `src/lib/desktop.ts`, `src/App.tsx` | Task 11: `onOpenDataMigration`, dialog mounted in App | file dialogs, menu events | as above |
| `src/components/sql-editor/ObjectTree.tsx`, `ObjectSidebar.tsx` | Task 9: Data Migration… on the Tables heading | Dump SQL File… on a table | Different menus (heading vs. table); rebase |
| `src/hooks/useQuery.ts` | Tasks 9–10: client functions | Run and Dump calls | Append-only sections |
| `tests/desktop-smoke/smoke.mjs` | Task 12: one check after the import checks | its own checks | Separate checks; mind the 8-minute limit |
| `.claude/CLAUDE.md`, `CAPABILITY-MAP.md`, `docs/features/audit-log.mdx`, `docs/features/sql-editor.mdx` | Task 12 | its docs task | Separate sections/rows |

## Risks and Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| DDL built from the catalog is wrong for some feature (identity options, exclusion constraints, domain checks, opclasses, odd names) | High | Unit tests per feature; round trips on PGlite, 16 and 19 with a fixture holding every in-scope feature; same-name `pg_dump --schema-only` comparison |
| Catalog columns differ between versions (15: `confdelsetcols`; 18: NOT NULL constraints in `pg_constraint` with names, NOT VALID NOT NULL, virtual generated columns, `NOT ENFORCED`, temporal keys) | High | A branch per column on `server_version_num`. Tested on 16, PGlite (17) and 19, with a 19-only part of the fixture. 19 → 16 with that part fails with Postgres's message (assumption 8). 18 binaries are installed if a case needs them |
| PGlite serves one client at a time, and crashes on statements over about 1,000 rows | Med | Two PGlite instances as source and target, with small batch limits; same-database runs on scratch clusters (open question 1) |
| Savepoints nest, so a Replace table's delete (children first) and load (parents first) can't each sit in a savepoint of their own | Med | FK-linked existing tables share a savepoint (open question 3); tested with Continue on error |
| The read-ahead iterator leaves a pending `next()` (an unhandled rejection) or an open portal when a table fails | Med | Close the iterator (`return()`) and catch the pending promise; tests fail a table mid-copy, then check the connection is usable and no warning was logged |
| The source session is ended while idle in its transaction (the target building a large index) by `idle_in_transaction_session_timeout` or 17+'s `transaction_timeout` | Med | Set both to 0 on the source session, as `pg_dump` does (open question 7) |
| A connection's own `statement_timeout` ends a long index build | Low | Postgres's message names it, as for the import; kept, because the user set it |
| Two connections reach one database under different ids, and Drop and recreate waits forever on the run's own source lock | Med | The run compares both sessions' database, address, port and postmaster start time |
| Scratch clusters make vitest slow or flaky (ports, `initdb` time, leftovers) | Med | One cluster per version per test file, started in `beforeAll` on a free port with its socket in a temp folder, stopped and removed in `afterAll`; a check that no process or folder is left |
| The 2 GB scale table fills the disk | Low | Its text compresses in TOAST, so it takes little space on disk, but each value still streams as 10 KB; folders under the OS temp directory are removed after the run |
| A key whose index is in another tablespace (`pg_get_constraintdef` prints `USING INDEX TABLESPACE`) | Low | Fails with Postgres's message when the target lacks the tablespace (open question 10) |
| Conflicts with `sql-files` in shared files | Med | The table above: Task 1 first, append-only blocks, the menu task late |
| Local packaged-app and browser checks need a real database (the PGlite stand-in can't run a migration) | Med | A scratch Postgres 16 cluster in the scratchpad on its own port (55440), seeded with `seed.sql`, stopped after each use; your system clusters aren't touched |

## Open Questions

Each has a proposal; the plan assumes it.

1. **PGlite and the spec's "same database (PGlite)" run test.** One PGlite database serves
   one client at a time, so a run's two sessions can't both connect to it. Proposal: the
   default suite runs between two PGlite instances. Same-database runs use the scratch 16
   and 19 clusters.
2. **Real-cluster tests in `pnpm test --run`.** Proposal: the tests find
   `/usr/lib/postgresql/{16,19}/bin` themselves and skip a version that's missing.
   - The release workflow's Linux job (ubuntu-24.04 has 16 installed) would then run the
     16 tests. Windows skips them.
   - The alternative: make them opt-in with an environment variable, as the scale tests are.
3. **Continue on error with FK-linked existing tables.** Proposal: existing tables (Append
   or Replace rows) linked by foreign keys among the selected tables share one savepoint.
   - Without Continue on error nothing changes anyway.
   - With it, one failure rolls back the whole group, and Details says so.
4. **A self-referencing existing table** (`employees.manager_id`) appended in several
   batches can fail when a row refers to a row in a later batch. Proposal: it isn't a cycle
   that stops Review. Review warns and suggests Drop and recreate, and a failure carries
   Postgres's message.
5. **References between two renamed source schemas** (copying `a` → `a2` and `b` → `b2`,
   where a column of `a.t` has type `b.mood`, or a default calls `nextval('b.s')`).
   Proposal:
   - types from a copied schema are built from the catalog and mapped;
   - expressions stay as Postgres prints them;
   - Review's warning covers any copied source schema an expression names, not only the
     table's own. It finds names with the parser, and sequences in defaults with
     `pg_depend`.
6. **A sequence in a schema not being copied, named in a default.** Proposal: as with types
   from other schemas, it must exist in the target, or Review stops.
7. **Timeouts on the source session.** Proposal:
   - set `idle_in_transaction_session_timeout` and `transaction_timeout` (17+) to 0 on the
     source, as `pg_dump` does;
   - keep each connection's own `statement_timeout` and `lock_timeout` on both sides.
8. **Settings on the target session.** Proposal: the target also gets `DateStyle ISO` and
   `IntervalStyle postgres`, so it reads the source's text as written, whatever its
   defaults.
9. **Demo mode (`--demo`, PGlite).** A run there would wait for its own second connection.
   Proposal: hide both entry points and refuse the RPCs in demo mode.
10. **What isn't copied but isn't in the spec's list:**
    - table storage settings: reloptions such as `fillfactor`, column storage and
      compression, statistics targets, replica identity, tablespaces;
    - a column that is generated only in an existing target table.

    Proposal: none of these are copied. Review's not-copied line names the storage settings
    as a group. A column generated only in the target is left out of the insert, with a
    warning.
11. **Tools → Data Migration… with no database open, or on the Settings page.** Proposal:
    the dialog is mounted at the app level and opens over any page. It starts with the open
    database as the source, if there is one.
12. **The fidelity check "apart from the schema name".** Comparing the dumps that way would
    mean rewriting dump text. Proposal: compare `pg_dump` output for copies under the same
    schema name in another database or server. Check renamed copies in the catalog
    (criterion 3).
