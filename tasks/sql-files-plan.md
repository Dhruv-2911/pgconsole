# Implementation Plan: sql-files

Active module: `sql-files` ([SPEC-sql-files.md](../SPEC-sql-files.md), approved 2026-12-23).
Index: [CAPABILITY-MAP.md](../CAPABILITY-MAP.md). Previous module:
[done/data-import-plan.md](done/data-import-plan.md).
Detailed tasks: [sql-files-todo.md](sql-files-todo.md). Archive both files to `tasks/done/` when the module is done.

Status: **Approved 2026-12-23** (your "Go ahead"): the open questions' proposals are adopted,
15 and 16 answered 2026-12-23 ("pin the hash and bundle the DLLs"): the zip is pinned
(SHA-256 f46b3a4e…37e80), `vcruntime140.dll` ships from Visual Studio's redistributable files, and
the LGPL DLLs are gettext 1.0 (`libintl-8.dll`) and libiconv 1.19 (CI run 51304440968). Shared groundwork landed first as 67c7f56 (the import engine's insert
helpers exported; `tests/pg-cluster.ts`). One commit per task on `feat/desktop-settings`.
Pushes are CI dry runs. Tagging and releasing it is your call after the review and is not a
task here.

## Overview

1. **Reading files, test-first:** the statement-boundary lexer (decision 5) and the `COPY`
   text decoder, proven on real plain dumps from `pg_dump` 16, 17, 18 and 19 before anything
   runs them. This is the riskiest part, so it comes first.
2. **Running files:** the runner (both modes, stop or continue, psql lines, `COPY` data
   through data-import's batch engine, cancel), tested on PGlite, then on scratch clusters:
   the round trip with `pg_dump` 16–19 and the 1 GB scale test. Then `RunSqlFile`, run
   tokens and the `sql.file` audit.
3. **Dumping:** `pg-tools.ts` finds and versions `pg_dump`; `dump-file.ts` runs it into
   `<file>.part`; `DumpToFile` and the `data.dump` audit.
4. **Packaging `pg_dump`:** on Windows, the release workflow fetches EDB's PostgreSQL 19
   zip (pinned URL and SHA-256), bundles `pg_dump.exe`, its DLLs and their licences, and
   checks every import with `dumpbin`; on Linux, the `.deb` recommends `postgresql-client`.
5. **The desktop bridge:** the main process opens and saves editor files (only files chosen
   in a dialog), gives the backend run tokens and the bundled `pg_dump`'s path, and the File
   menu gets Open…, Save, Save As…, Run SQL File… and Dump SQL File….
6. **Editor files:** query tabs tied to files: the file's name, ●, the path on hover, the
   close prompt, the check for changes on disk.
7. **The UI for running and dumping:** the Run SQL File dialog and notices (Show Errors),
   the Dump SQL File dialog (File menu and a table's context menu), the `pg_dump` path in
   Settings.
8. **Smoke test and docs:** the packaged app opens, edits and saves a file, dumps the smoke
   database and runs the dump into a second database, on both systems; dry runs until green.

## Architecture Decisions

- **The lexer is pull-based and character by character** (no regex; the one place SQL is
  split outside the parser). It is fed decoded text and returns one item at a time: a
  statement (text and first line), a psql line, or, once the runner has switched it to
  `COPY` data, the data lines up to `\.`. It keeps only text not yet returned, so memory is
  one statement. The runner decides that a statement is `COPY … FROM stdin` with the parser,
  then switches the lexer.
- **Each statement goes through `detectRequiredPermissions` and the permission check, then
  runs alone** with postgres.js `unsafe()` (simple protocol, no parameters) on one session
  (`createClient`, `max: 1`), so the file's own `SET`, `BEGIN` and `COMMIT` act as in psql.
  The runner takes the permission check as a callback; the RPC passes `requirePermissions`.
- **`COPY` data never goes to the server as `COPY`.** The parser's raw `CopyStmt` gives the
  table and columns; the catalog (`'<table>'::regclass`, so an unqualified name follows the
  session's `search_path`) gives their types; lines are decoded to `ImportRow`s (the file's
  line as the row) and loaded with data-import's `inBatches` and `insertSql` (exported
  from `import-file.ts`), a savepoint per batch, and `findBadRow` labelled "Line".
- **Tokens:** run tokens are a third registry (`sql-file` messages, 30 minutes, taken by the
  run). A dump writes the file the export's Save dialog chose (`chooseExportFile({ format:
  'sql' })`, the export registry, **Show in Folder** as for exports): both are writes from
  the Save dialog that need `export`.
- **Editor files belong to the main process** (assumption 2). `desktop/sql-file-io.ts` is
  Electron-free and unit-tested (read with the 2 MB and UTF-8 checks, line endings and BOM,
  `.part` writes, the chosen-files list in `sql-files.json`, the changed-on-disk check);
  `desktop/sql-files.ts` holds the dialogs and IPC handlers, as `update-policy.ts` and
  `updater.ts` are split. The page gets text with LF line endings and sends the tab's file
  record back on Save.
- **● is the page's:** a fast 53-bit string hash of the text against `file.savedHash`; the
  saved text isn't stored twice.
- **`pg_dump` runs with an argument array** and an environment built from the backend's
  minus every `PG*` variable, plus `PGHOST`, `PGPORT`, `PGUSER`, `PGDATABASE`, `PGPASSWORD`,
  `PGSSLMODE` and `PGCONNECT_TIMEOUT`. The main process sends the bundled path (Windows) in
  the `init` message; the Settings path is `pg_dump_path` in `settings.json`.
- **The Windows bundle has one description:** `scripts/pg-windows.json` (version, URL,
  SHA-256, the files to take, the licence files). `build/pg-win/` is fetched in CI only and
  gitignored; `win.extraResources` installs it as `resources/pg`.
- **Tests:** PGlite for the runner and the RPCs; scratch clusters of the installed 16–19
  (`/usr/lib/postgresql/<v>/bin`), started by `tests/pg-cluster.ts` under the test's temp
  folder, for the opt-in tests (`PGCONSOLE_PG_DUMP_TEST=1`, `PGCONSOLE_SCALE_TEST=1`); fake
  `pg_dump` shell scripts for choice, failure and cancel (skipped on Windows, where vitest
  runs in CI too; the Windows smoke test covers the real one).

## Task List

### Phase 1: Reading files
- [ ] Task 1: The statement-boundary lexer
- [ ] Task 2: `COPY` text decoding; real `pg_dump` 16–19 dumps through the lexer and the parser

### Checkpoint A: Reading
- [ ] vitest, `tsc -b`, the strict check, touched-file lint
- [ ] The four fixture dumps split into statements, psql lines and `COPY` blocks; every block decodes to the source's row count; the statements the parser can't parse (if any) are listed for open question 2

### Phase 2: Running files
- [ ] Task 3: The runner, tested on PGlite
- [ ] Task 4: Round trip with `pg_dump` 16–19, cancel and scale, on scratch clusters
- [ ] Task 5: `RunSqlFile`, run tokens and the `sql.file` audit

### Checkpoint B: Running
- [ ] vitest, `pnpm build`, `pnpm test:api`, `tsc -b`, the strict check, touched-file lint
- [ ] The round trip is green for 16, 17, 18 and 19 in both modes; Cancel of a running statement returns within a second
- [ ] A 1 GB dump (10,000,000 `COPY` rows) runs with the backend's memory growing by less than 200 MB

### Phase 3: Dumping
- [ ] Task 6: Finding `pg_dump` (`pg-tools.ts`)
- [ ] Task 7: Dumps (`dump-file.ts`), `DumpToFile` and the `data.dump` audit

### Checkpoint C: Dumping
- [ ] vitest, `pnpm build`, `pnpm test:api`, `tsc -b`, the strict check, touched-file lint
- [ ] Each scope and content runs back into an empty database with the same objects and rows (scratch cluster)
- [ ] In the packaged app, `DumpToFile` called from the page's console with a token from `chooseExportFile({ format: 'sql' })` writes a dump with the installed `pg_dump` (a child process from Electron's utility process works)

### Phase 4: Packaging `pg_dump`
- [ ] Task 8: Windows: fetching and checking `pg_dump` 19 (scripts, tested without a download)
- [ ] Task 9: Windows: `pg_dump` in the installer and the release workflow
- [ ] Task 10: Linux: the `.deb` recommends `postgresql-client`

### Checkpoint D: Packaging
- [ ] A dry run is green on both systems: the installed Windows app's `resources\pg\bin\pg_dump.exe --version` prints 19, every DLL it imports is bundled or part of Windows, the licence files are installed; the `.deb` recommends `postgresql-client`
- [ ] The installer's growth is reported (estimate 15–20 MB)

### Phase 5: The desktop bridge
- [ ] Task 11: Editor files in the main process
- [ ] Task 12: Run tokens and the bundled `pg_dump` path to the backend

### Checkpoint E: Bridge
- [ ] vitest, `pnpm build`, `tsc -b`, the strict check, touched-file lint
- [ ] In the packaged app, from the page's console: open, save and save-as through the bridge; a write to a path not chosen is refused; `RunSqlFile` with a token from `chooseSqlFile()` runs the file, and the token is then refused

### Phase 6: Editor files
- [ ] Task 13: The File menu
- [ ] Task 14: Tabs tied to files

### Checkpoint F: Editor files
- [ ] vitest, `pnpm build`, `tsc -b`, touched-file lint
- [ ] A UI check in the packaged app: open a CRLF file with a BOM, edit (●), save (bytes kept), close prompt, changed-on-disk prompt, quit and relaunch (text, file and ● back)

### Phase 7: Running, dumping and Settings in the UI
- [ ] Task 15: Run SQL File: dialog, progress, Show Errors
- [ ] Task 16: Dump SQL File: dialog, the File menu and a table's context menu
- [ ] Task 17: The `pg_dump` path in Settings

### Checkpoint G: UI
- [ ] vitest, `pnpm build`, `pnpm test:api`, `tsc -b`, the strict check, touched-file lint
- [ ] UI checks in the packaged app for Run SQL File (both modes, an error, Cancel), Dump SQL File (each scope, Show in Folder) and the Settings path

### Phase 8: Smoke and docs
- [ ] Task 18: Smoke checks on both systems, docs; dry runs

### Checkpoint H: Complete
- [ ] A dry run is green on both systems with the new smoke checks (Windows dumps with its bundled `pg_dump` 19, Linux with the runner's installed client)
- [ ] All 9 spec success criteria checked, with evidence; `CAPABILITY-MAP.md` and `.claude/CLAUDE.md` updated; branch pushed
- [ ] **Human review**

## Parallelization

Done in order in one session. Tasks 1–5 are a chain. Task 6 needs nothing and Task 7 needs
Tasks 4–6. Tasks 8–10 depend on none of the app's code and can move earlier. Finding out
whether EDB publishes a PostgreSQL 19 binaries zip, and pinning its SHA-256, needs your OK
for one download (open question 16), so it's best asked early. Task 11 can also start at
any time. Tasks 12–17 need the RPCs (5, 7) and the bridge (11–13).

## Shared files (with `data-migration`, implemented at the same time)

| File | sql-files task | What both do |
|---|---|---|
| `server/lib/import-file.ts` | 3 | Both export `insertSql` and `inBatches` (this module also `findBadRow` with a "Line" label). Whichever lands first makes the export; the other rebases onto it |
| `proto/query.proto`, `server/services/query-service.ts` | 5, 7, 17 | Both add RPCs, messages and handlers at the end; `toAuditLogEntry`'s `sql:` line (the `data.import` case) gains a case in each. Rebase, then `pnpm gen` |
| `server/lib/audit.ts` | 5, 7 | Both add an event to the `AuditEvent` union and a function (`sql.file`, `data.dump`; `data.migrate`) |
| `desktop/menu.ts`, `desktop/main.ts`, `desktop/preload.ts`, `src/lib/desktop.ts`, `tests/desktop-menu.test.ts` | 12, 13 | File items here, a Tools menu there. `desktop-menu.test.ts` checks the menu list; agree on the order (File, Edit, View, Tools, Help) and on one menu-command channel to the page |
| `src/components/sql-editor/ObjectTree.tsx`, `ObjectSidebar.tsx` | 16 | **Dump SQL File…** on a table here; **Data Migration…** on the Tables heading there |
| `src/hooks/useQuery.ts`, `src/components/sql-editor/SQLEditorLayout.tsx` (or `src/App.tsx`) | 14–16 | Streaming hooks and where menu commands are received |
| `tests/pg-cluster.ts` (new, Task 4) | 4 | Both need scratch clusters 16–19 for tests; one helper |
| `tests/desktop-smoke/smoke.mjs`, `tests/desktop-smoke/seed.sql` | 18 | Both add checks; this module adds a second, empty database |
| `.claude/CLAUDE.md`, `CAPABILITY-MAP.md`, `docs/features/audit-log.mdx` | 18 | Both document their RPCs, gating, audit events and status |

Tasks 1–4 touch only `import-file.ts` among these. A workable order: this module's Tasks
1–4 while data-migration builds its DDL and plan; then the two modules' RPC tasks one after
the other; then the menus.

## Risks and Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| The lexer ends a statement in the wrong place (dollar-quote tags, `E''` strings, nested comments, `BEGIN ATOMIC` bodies, a read-chunk boundary) and the run goes wrong | High | psql's rules, character by character (open question 1); every construct tested split at every position; four real dumps in Task 2; the round trip compares `pg_dump --schema-only` of source and target |
| `@libpg-query/parser` is 17.7 (PostgreSQL 17 grammar); `pg_dump` 18/19 of an 18/19 server may write syntax it can't parse, which today stops the statement | High | Task 2 lists such statements from real dumps before the runner is written; open question 2 decides what happens |
| EDB doesn't publish a PostgreSQL 19 binaries zip, or its URL moves | High | Confirm before Task 8 (open question 16); the URL and SHA-256 are pinned in the repo and the zip is cached in CI |
| `pg_dump.exe` or `libpq.dll` imports a DLL that isn't bundled and isn't part of Windows (the Visual C++ runtime) | Med | `dumpbin /dependents` over every bundled file against an allowlist of Windows DLLs (the runner's System32 has the VC++ runtime, so it can't be the reference); open question 15 |
| A child process from Electron's utility process fails in the packaged app | Med | Checked at Checkpoint C on Linux and by the Windows dry run in Task 9 |
| PGlite serves one session and crashes on `COPY` and on statements of more than about 1,000 rows | Med | The runner never sends `COPY`; batch limits are a parameter (small in PGlite tests); cancelling a running statement is tested on a scratch cluster |
| A dump made as a non-superuser has statements that need a superuser on restore | Med | The round trip and the smoke test dump and run as a non-superuser role, as users will |
| Memory on a 1 GB file | Med | One statement or one batch at a time; the scale test measures it |
| Two or three 2 MB file tabs exceed the page's storage, and today's save ignores the error | Med | Open question 14 |
| `/usr/bin/pg_dump` on Debian and Ubuntu is `pg_wrapper`, which picks a version itself | Low | `pg-tools.ts` resolves `PATH` entries and skips `pg_wrapper`; the real binaries are found under `/usr/lib/postgresql/*/bin` |
| Only `pg_dump` 16–19 are installed here (story 7 says 13–19) | Low | The plain format's constructs are the same; the lexer and `COPY` tests cover each one |
| Local runs need real databases | Med | Scratch clusters from the installed packages, in the scratchpad or the test's temp folder on their own ports, stopped after each use; your system clusters aren't touched |

## Open Questions

Spec gaps found while planning. Each has a proposal; the spec isn't changed.

1. **`BEGIN ATOMIC` bodies:** `pg_dump` 14+ writes SQL-standard function bodies as `CREATE
   FUNCTION … BEGIN ATOMIC …; …; END`, and the spec's rules end the statement at the first
   inner `;`. Proposal: as psql's lexer does, inside `CREATE [OR REPLACE] FUNCTION|PROCEDURE`
   the words `BEGIN` … `END` (and `CASE` … `END` within) nest, and a `;` inside doesn't end
   the statement.
2. **Statements the parser can't parse:** `detectRequiredPermissions` throws on them, which
   would stop the run (and the round trip, if `pg_dump` 18/19 writes newer syntax).
   Proposal: as `.claude/CLAUDE.md` says ("unparseable SQL defaults to `admin`"), such a
   statement needs `admin` and runs (always allowed in settings mode); in one transaction,
   Postgres's own error (SQLSTATE 25001) gives the "can't run inside a transaction" message.
3. **`COPY` in "Each statement on its own":** proposal: a `COPY` is all or nothing, as in
   psql. Its batches run in a transaction of their own, or under a savepoint when the
   file's own `BEGIN` is open (tracked from the file's transaction statements, which the
   parser identifies).
4. **One transaction and transaction statements:** the existing `transactionSafe` flag also
   stops on `SAVEPOINT`/`RELEASE`/`ROLLBACK TO` (which don't end the transaction) and on
   `ANALYZE` (parsed as `VACUUM`). Also, `pg_dump` wraps large-object data in `BEGIN;` …
   `COMMIT;`, so a dump with large objects stops a one-transaction run there. Proposal:
   accept all three; the message says to choose "Each statement on its own".
5. **A permission refusal during a run that continues past errors:** proposal: it stops the
   run in both modes (it isn't a SQL error), and the audit records the run as failed.
6. **The menu bridge:** greying items out needs the page to tell the main process when a
   database is open, and menu commands need a channel to the page; the spec lists only
   `openSqlFile`, `saveSqlFile`, `saveSqlFileAs` and `chooseSqlFile`. Proposal: add
   `onFileCommand(callback)` and `setDatabaseOpen(open)`. Also grey out **Dump SQL File…**
   with no database (the spec names Open, Save, Save As and Run SQL File).
7. **Close Others / Close to the Right / Close All** with changed file tabs: proposal: ask
   for each changed tab in turn; Cancel stops at that tab.
8. **A file already open** in a tab of the same database: proposal: Open switches to it.
9. **Mixed line endings:** proposal: the first line break decides, and Save writes that one
   throughout. A tab without a file saves LF without a BOM; Save As keeps the tab's file's
   line endings and BOM.
10. **A Settings path too old for the server:** proposal: the others are tried; if none
    fits, the message names the Settings one and its version. Settings has a text field,
    checked with `--version` on Save ("pg_dump 17.2"); no file dialog (a **Choose…** button
    would need another bridge call).
11. **Success criterion 5 and partial dumps:** a "Data Only" dump can't run into an empty
    database, and a table or schema dump that refers to something outside it (a type, a
    referenced table) can't either. Proposal: the test runs the structure-only dump of the
    same scope first, then the data-only one; the scope tests use self-contained schemas and
    tables.
12. **`verify-full`:** postgres.js checks the server against Node's CA list; libpq needs a
    root certificate. Proposal: `PGSSLROOTCERT=system` with `verify-full` (libpq 16+; an
    older `pg_dump`, such as Ubuntu 22.04's 14, then fails with its own message). The stored
    `ssl_ca` isn't used by the app's own connections, so `pg_dump` doesn't use it either.
13. **`COPY` forms:** proposal: `COPY … FROM stdin` with any option other than `FORMAT
    text` (CSV, binary, DELIMITER, NULL, HEADER…) stops the run naming its line, as does
    `COPY … TO stdout`.
14. **Big tabs and the page's storage:** every database's tabs share one localStorage entry
    (about 5 MB), and a failed save is ignored today, so two or three 2 MB file tabs would
    stop every tab from being kept (against story 3). Proposal: one notice when the tabs
    can't be saved; nothing else changes.
15. **DLLs outside decision 7:** if `pg_dump.exe` or `libpq.dll` imports the Visual C++
    runtime (`VCRUNTIME140.dll`), it isn't part of Windows and isn't in decision 7's licence
    list; bundling it (Microsoft's redistributable licence) is an "ask first".
16. **The zip and its hash:** pinning the SHA-256 needs one download (your OK: locally, or a
    CI run that only prints the hash); and whether EDB publishes a PostgreSQL 19 binaries
    zip at all needs checking. If it doesn't, where `pg_dump.exe` comes from is your call.
