# Spec: sql-files

Module of [CAPABILITY-MAP.md](CAPABILITY-MAP.md). Builds on `desktop-shell` (native menus and
dialogs), `data-export` (the Save-dialog bridge, the file-token registry, `.part` files) and
`data-import` (the Open-dialog bridge and its batched insert engine). Status: **Approved
2026-12-23** (your answers: 1a, 2a, 3a, 4a, with `pg_dump` bundled on Windows; the four open
questions accepted as proposed, decisions 5–8).

## Objective

Work with `.sql` files from the desktop app the way pgAdmin's Query Tool, Navicat and DBeaver
do: open a file in an editor tab and save it back, run a file against a database without
opening it (a `pg_dump` dump included), and dump a table, a schema or a database as SQL with
`pg_dump`. Today the editor's tabs live only inside pgconsole, and there is no way to run or
make a dump.

### User stories

1. **File → Open…** (Ctrl+O) shows the Open dialog for `.sql` files. The file opens in a new
   query tab of the current database; the tab's title is the file's name, and hovering it
   shows the full path.
2. When I change the text, the tab shows **●**. **File → Save** (Ctrl+S) writes it back to the
   file; **Save As…** (Ctrl+Shift+S) asks for a new file, and the tab follows it. Save on a tab
   with no file works as Save As.
3. Closing a tab with unsaved changes asks: **Save**, **Don't Save** or **Cancel**. Quitting
   doesn't ask: like every tab today, it comes back with its text, its file and its ●.
4. If the file changed on disk since I opened or saved it, Save asks before overwriting it.
5. **File → Run SQL File…** shows the Open dialog, then a dialog with the file's name and size,
   the database it will run on (the current one) and how to run it:
   - **One transaction** (the default): all of it or nothing, as an import;
   - **Each statement on its own**, stopping at the first error, or continuing past errors.
6. While it runs, a notice shows the statements run and how much of the file is read, with
   **Cancel**. At the end it says how many statements ran on which database and how many
   failed; **Show Errors** lists each failed statement's line and message.
7. A plain-format dump from `pg_dump` (any version from 13 to 19) runs: its `COPY … FROM stdin`
   data loads, and its `\restrict`/`\unrestrict` lines are skipped.
8. **File → Dump SQL File…** dumps the current database or one of its schemas; right-clicking
   a table offers **Dump SQL File…** for that table. I choose **Structure and Data**,
   **Structure Only** or **Data Only**, and a file in the Save dialog. A notice shows what is
   being dumped, with **Cancel**, and then the file's name and size with **Show in Folder**.
9. On Windows the dump works out of the box. On Linux it uses the PostgreSQL client tools that
   are installed; if none can dump this server, the message says which version is needed and
   the command that installs it.
10. A dump made here runs back with Run SQL File into an empty database and gives the same
    objects and rows.

## Scope

**In:**
- File menu: Open…, Save, Save As…, Run SQL File…, Dump SQL File…; **Dump SQL File…** in a
  table's context menu.
- Editor tabs tied to files: the file's path, a ● for unsaved changes, a prompt before
  closing, a check for changes on disk before saving.
- A file runner in the backend: streamed, statement by statement through the same permission
  check as the editor, with `COPY … FROM stdin` data and `\restrict`/`\unrestrict` handled.
- Dumps by `pg_dump` (plain format), found or bundled, matched to the server's version.
- `pg_dump` 19 and the DLLs it needs, bundled in the Windows installer, with their licence
  notices. The `.deb` recommends `postgresql-client`.
- A **pg_dump** path in Settings, for a `pg_dump` the app doesn't find.
- Unit, RPC, scale and smoke tests.

**Out:**
- Open Recent, dropping files on the window, opening `.sql` files from the file manager (your
  answer 1a).
- `pg_dumpall` (roles, tablespaces, every database), the custom, directory and tar formats,
  and `pg_restore`.
- psql commands other than `\restrict` and `\unrestrict` (`\connect`, `\i`, `\set`, `\copy`…):
  a file that has them stops at that line.
- `COPY … FROM stdin` in CSV or binary format (`pg_dump` writes text format), and `COPY … TO
  stdout` in a file.
- Encodings other than UTF-8 (dumps are made with `--encoding=UTF8`).
- The browser version (`pgconsole.toml` servers): the server can't read or write the user's
  disk.
- Bundling `psql` or `pg_restore`, and bundling anything on Linux.

## Assumptions

1. **Where it runs:** the desktop app only, as import and export.
2. **Reading and writing editor files is the main process's job,** not the backend's: no SQL
   runs. The main process writes only files the user chose in an Open or Save dialog (it keeps
   that list in the data folder, so Save still works after a restart).
3. **Size limit in the editor:** files up to 2 MB open in a tab (tabs are kept in the page's
   storage, which holds about 5 MB); a bigger file is refused with "Use File → Run SQL File…
   for files over 2 MB".
4. **Line endings and the byte-order mark** are kept as the file had them.
5. **Permissions:** every statement of a run goes through the parser-based permission check
   the editor uses (`detectRequiredPermissions`); `COPY … FROM stdin` needs `write`. A dump
   needs `read` and `export`, like Export…. Settings mode has no IAM, so the desktop app
   allows everything; the checks stay for when it has.
6. **Audit:** one event per run (`sql.file`: the file's name, the mode, statements run and
   failed, and whether it completed, failed or was cancelled) and one per dump (`data.dump`:
   scope, content, file name, size, outcome). See decision 6.
7. **The run's database:** the current database. The session starts with the editor's
   `search_path` (the selected schema, then `public`), and `SET`s in the file last for the
   rest of the run, as in psql.
8. **Dumps are portable by default:** `--no-owner --no-privileges`, so they run on another
   server whose roles differ; a checkbox adds owners and privileges back.

## Design

### Editor files

- A query tab gains `file?: { path, name, eol: 'lf' | 'crlf', bom: boolean, mtimeMs, size,
  savedHash }`. The ● shows while a hash of the text differs from `savedHash`, so the saved
  text isn't stored twice.
- The preload bridge gets `openSqlFile()`, `saveSqlFile(path, text, expected)` and
  `saveSqlFileAs(suggestedName, text)`, handled by `desktop/sql-files.ts`:
  - **Open:** the Open dialog (`.sql`, then all files), refuses files over 2 MB and files that
    aren't UTF-8, notes the line endings and BOM, returns the text with LF line endings.
  - **Save:** writes `<file>.part` and renames it over the file, with the file's line endings
    and BOM. If the file's mtime or size differs from `expected`, it asks first
    (**Overwrite**, **Save As…**, **Cancel**).
  - Paths the page sends are written only if they are in the list of chosen files.
- File menu items are sent to the page, as **Settings…** is now; with no database open, Open,
  Save, Save As and Run SQL File are greyed out.

### Running a file

- **Choosing:** the Open dialog in the main process gives the backend the path under a
  one-time token, as import does (30 minutes; the run uses it up).
- **RPC `RunSqlFile`** (streaming): connection, token, mode (`transaction` | `statements`),
  `continue_on_error`. It streams progress (statements run, bytes read, the current line)
  and ends with the counts, up to 1,000 errors (line and message) and up to 1,000 skipped
  `SET`s (line and setting; decision 9).
- **Reading:** the file is read as a stream and decoded as UTF-8. A statement-boundary lexer
  finds where each statement ends, the way psql's own lexer does: it follows `'…'`, `E'…'`,
  `"…"`, dollar quotes (`$tag$…$tag$`), `--` and nested `/* */` comments, and parentheses,
  and ends a statement at a `;` outside all of them. It only finds boundaries; every
  statement is then parsed with `@libpg-query/parser` for its kind and permissions, as
  `.claude/CLAUDE.md` requires (decision 5). A statement over 64 MB stops the run.
- **psql lines:** at the start of a statement, a line beginning with `\` is a psql command:
  `\restrict` and `\unrestrict` are skipped (they guard psql's own commands, and this runner
  runs none); any other stops the run: "Line 12: \connect isn't supported. Run the file on
  the database it's for, without its \connect lines."
- **`COPY … FROM stdin`:** the parser gives the table and columns (all non-generated columns,
  in order, without a list). The lines up to `\.` are decoded as `COPY` text format (tab
  between fields, `\N` for NULL, `\t`, `\n`, `\\`, octal and `\x` escapes) and loaded by
  data-import's engine: batches of `INSERT … SELECT … FROM unnest(…)`, up to 1,000 rows or
  1 MB, values as text cast to the column's type. A bad value names its line in the file.
  (Not `COPY` itself: postgres.js 3.4 never settles a `COPY FROM STDIN` the server rejects.)
- **One transaction:** `BEGIN` first; each statement in order; on an error, `ROLLBACK` and
  stop with the line and message. A statement that can't run in a transaction (`VACUUM`,
  `CREATE DATABASE`, `CREATE INDEX CONCURRENTLY`…) or one that ends it (`BEGIN`, `COMMIT`,
  `ROLLBACK`) stops the run when it is reached, and nothing is changed: "Line 40: VACUUM
  can't run inside a transaction. Choose 'Each statement on its own'." A `SET` of a setting
  the server doesn't have is skipped, in both modes (decision 9), so a newer `pg_dump`'s
  `SET transaction_timeout = 0` doesn't stop its dump of an older server here.
- **Each statement on its own:** one session, autocommit; the file's own `BEGIN`/`COMMIT`
  work. **Stop at the first error** (the default) or **continue past errors**, as psql
  does without and with `ON_ERROR_STOP`.
- **Cancel:** between statements and between `COPY` batches; a statement that is running is
  cancelled with the backend's PID, and after a second the session is closed. In one
  transaction, nothing is changed; statement by statement, what ran stays.
- **Errors:** the line of the statement's first character, plus Postgres's position inside
  it when it gives one.
- **Memory:** the file is never held whole: one statement, or one batch of `COPY` rows, at a
  time.

### Dumping

- **RPC `DumpToFile`** (streaming): connection, a Save-dialog token (as Export…), scope
  (`database` | `schema` | `table`, with the names), content (`structure_and_data` |
  `structure` | `data`), `owners_and_privileges`, `clean` (DROP … IF EXISTS before each
  CREATE) and `inserts` (INSERT statements, 1,000 rows each, instead of COPY).
- **Running `pg_dump`:** `--format=plain --encoding=UTF8 --verbose --file=<file>.part`, plus
  `--schema-only` / `--data-only`, `--no-owner --no-privileges` unless chosen, `--clean
  --if-exists`, `--inserts --rows-per-insert=1000`, and `--schema="<name>"` or
  `--table="<schema>"."<table>"` with the names quoted so pattern characters stay literal.
  The connection goes in the environment (`PGHOST`, `PGPORT`, `PGUSER`, `PGDATABASE`,
  `PGPASSWORD`, `PGSSLMODE`…), never in the arguments. `--verbose` lines give the notice
  ("Dumping public.orders"). On success `<file>.part` is renamed to the file; on an error or
  Cancel (the process is stopped) it is deleted and the message shows `pg_dump`'s own last
  lines.
- **Finding `pg_dump`** (`server/lib/pg-tools.ts`), checked in this order:
  1. the path set in Settings;
  2. the bundled one (Windows: `resources/pg/bin/pg_dump.exe`; the main process tells the
     backend where);
  3. installed ones: `/usr/lib/postgresql/*/bin/pg_dump` and `PATH` on Linux,
     `C:\Program Files\PostgreSQL\*\bin\pg_dump.exe` and `PATH` on Windows.

  Each is asked for `--version` once (cached by path and mtime). The newest whose major
  version is at least the server's is used (`pg_dump` dumps servers back to 9.2 and refuses
  newer ones). If none fits: "Dumping PostgreSQL 19 needs pg_dump 19 or newer. On Ubuntu or
  Debian: `sudo apt install postgresql-common && sudo
  /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh && sudo apt install
  postgresql-client-19`. Or choose a pg_dump in Settings."

### Packaging

- **Windows:** the release workflow downloads EDB's PostgreSQL 19 binaries zip from a pinned
  URL, checks its SHA-256 (kept in the repo), and copies `pg_dump.exe` and the DLLs it needs
  to `resources/pg/bin`, with `COPYRIGHT` and the libraries' licence files in
  `resources/pg/licenses`. The zip is cached between runs. CI checks that every DLL
  `pg_dump.exe` imports is in that folder or is part of Windows (`dumpbin /dependents`), and
  that the installed app's `pg_dump --version` runs from the runner. About 15–20 MB is added
  (estimate). A new PostgreSQL major means a new pinned URL and a release.
- **Linux:** the `.deb` adds `Recommends: postgresql-client` (apt installs it by default; the
  distributions' versions are 14 on Ubuntu 22.04, 16 on 24.04, 15 on Debian 12). Nothing is
  bundled.

## Tech Stack

- **No new npm dependency.** The boundary lexer and the `COPY` text decoder are our own; the
  inserts reuse data-import's engine; `pg_dump` runs with `child_process.spawn`.
- **New in the Windows installer:** `pg_dump.exe` 19 and its DLLs from EDB's binaries zip
  (PostgreSQL License; OpenSSL under Apache-2.0; zlib, lz4 and zstd under their BSD-style
  licences; libintl and libiconv under the LGPL, as separate DLLs with their licence and a
  link to their source; decision 7). Approved 2026-12-23.

## Commands

```
pnpm gen                                                  # after the .proto change
pnpm vitest run tests/sql-files-*.test.ts
pnpm test --run && pnpm build && npx tsc -b && pnpm test:api
PGCONSOLE_SCALE_TEST=1 PGCONSOLE_SCALE_PG_PORT=<port> pnpm vitest run tests/sql-files.scale.test.ts
pnpm desktop:pack && xvfb-run -a node tests/desktop-smoke/smoke.mjs --exe release/linux-unpacked/pgconsole --out <dir> …
```

## Project Structure

```
desktop/sql-files.ts                 Open/Save/Save As for editor files; the chosen-files list
desktop/menu.ts                      the File menu's new items
desktop/preload.ts, src/lib/desktop.ts   openSqlFile, saveSqlFile, saveSqlFileAs, chooseSqlFile
server/lib/sql-file/lexer.ts         statement boundaries and psql lines
server/lib/sql-file/copy-text.ts     COPY text-format decoding
server/lib/sql-file/run.ts           the runner: modes, permissions, COPY batches, cancel
server/lib/pg-tools.ts               finding and versioning pg_dump
server/lib/dump-file.ts              running pg_dump, .part file, progress, cancel
server/lib/import-file.ts            its batch engine, shared with COPY data
server/services/query-service.ts     RunSqlFile, DumpToFile
server/lib/audit.ts                  sql.file and data.dump events
proto/query.proto                    the two RPCs
src/components/sql-editor/hooks/useEditorTabs.ts   tabs with files
src/components/sql-editor/           tab titles and ●, close prompt, Run and Dump dialogs
src/pages/ (Settings)                the pg_dump path
scripts/                             fetching and checking the Windows binaries
electron-builder.config.cjs          resources/pg on Windows; Recommends on Linux
tests/sql-files-*.test.ts, tests/desktop-sql-files.test.ts, tests/desktop-smoke/smoke.mjs
```

## Testing Strategy

- **Lexer (unit):** quotes with `''`, `E'…'` with `\'`, quoted names with `;`, dollar quotes
  with and without tags and nested different tags, `--` and nested `/* */` comments, `;`
  inside parentheses (`CREATE RULE … DO (…; …)`), several statements on one line, a
  statement without a final `;`, CRLF, a BOM, psql lines, `COPY` data up to `\.`; text split
  across read chunks at every position.
- **COPY text decoding (unit):** every escape, `\N`, empty fields, and the output of
  `COPY … TO stdout` for the export's all-types sample table read back to the same values.
- **Runner (PGlite and a scratch cluster):** both modes, stop and continue, a statement that
  can't run in a transaction, the file's own `BEGIN`/`COMMIT`, a refused psql command, a bad
  `COPY` value named by line, cancel, permissions, audit, a used or unknown token.
- **Round trip (scratch cluster):** `pg_dump` 16, 17, 18 and 19 (installed here from PGDG)
  dump a database with every kind of object (sequences, identity, FKs, views, functions,
  triggers, enums, arrays, jsonb, bytea); Run SQL File loads each into an empty database;
  the objects (`pg_dump --schema-only` of both) and every row match.
- **Dumps (scratch cluster):** each scope and content; the options; `pg_dump` choice by
  version (fake `pg_dump` scripts for "too old" and "none"); cancel deletes the `.part`.
- **Editor files (desktop modules, unit):** line endings and BOM kept, the 2 MB and UTF-8
  refusals, writes only to chosen files, the changed-on-disk check.
- **Scale:** a 1 GB dump (10,000,000 rows of `COPY` data) runs with the backend's memory
  growing by less than 200 MB.
- **Smoke (packaged app, both systems in CI):** open, edit and save a file; Dump SQL File of
  the smoke database, then Run SQL File of it into a second database; compare the rows. On
  Windows with the bundled `pg_dump`, on Linux with the runner's installed client.

## Boundaries

- **Always:**
  - every statement of a run through the parser and the permission check;
  - audit every run and every dump;
  - pass the password to `pg_dump` only in its environment;
  - write files as `.part` and rename them when complete.
- **Ask first:**
  - any npm dependency; bundling anything more than `pg_dump` (psql, pg_restore) or bundling
    on Linux;
  - more psql commands, dump formats or options;
  - running files in the browser version.
- **Never:**
  - hand a file to `psql` (it would skip the permission check and the audit);
  - write a file the user didn't choose in a dialog, or read one they didn't choose;
  - hold a whole run file in memory, or put a password in a command line or a log;
  - commit part of a one-transaction run.

## Success Criteria

1. **Editor files:** a file opens, changes and saves with its line endings and BOM; the tab
   shows the name and ● until saved; closing a changed tab asks; Save asks before
   overwriting a file changed on disk; files over 2 MB or not UTF-8 are refused with their
   messages.
2. **Only chosen files:** the main process refuses to write a path that wasn't chosen in a
   dialog.
3. **Running files:** ordinary SQL in both modes, stop and continue; one transaction changes
   nothing when a statement fails or the run is cancelled; Cancel stops within a second; a
   refused psql command names its line.
4. **Dumps from `pg_dump` 16–19** (with `\restrict` lines and `COPY` data) load into an empty
   database with the same objects and rows.
5. **Our dumps:** each scope (database, schema, table) and content (structure and data,
   structure, data) runs back into an empty database with the same objects and rows.
6. **Finding `pg_dump`:** the newest suitable one is used; with none, the message gives the
   version and the install command; a path set in Settings wins.
7. **Windows bundle:** the installed app dumps with its bundled `pg_dump` 19 on the CI runner;
   every DLL it imports is bundled or part of Windows; the licence files are installed.
8. **Scale:** a 1 GB dump file runs with the backend's memory growing by less than 200 MB.
9. **No regressions:** vitest, `pnpm build`, `pnpm test:api`, `tsc -b`, the strict check,
   touched-file lint and the smoke test on both systems pass, and the release workflow stays
   green.

## Decisions (2026-12-23)

1. **Tabs tied to files,** pgAdmin-style (answer 1a).
2. **Run SQL File takes ordinary SQL and `pg_dump`'s plain output** (answer 2a): `COPY` data
   goes through data-import's engine, `\restrict`/`\unrestrict` are skipped, other psql
   commands stop the run.
3. **Both run modes,** one transaction by default (answer 3a).
4. **Dumps by `pg_dump`**, bundled on Windows (19, from EDB), installed on Linux, with a
   Settings path (answer 4a; bundling approved).
5. **A boundary lexer before the parser** (open question 1): a character-by-character lexer,
   no regex, only finds where statements end; `@libpg-query/parser` decides what each
   statement is and needs. `.claude/CLAUDE.md` names it as the one place that splits SQL
   outside the parser.
6. **One audit event per run** (`sql.file`) and one per dump (`data.dump`), not one per
   statement (open question 2); `.claude/CLAUDE.md` names it as the exception to "every
   path calls `auditSQL`".
7. **libintl and libiconv ship as separate DLLs** with the LGPL text and a link to their
   exact source releases (open question 3).
8. **Portable dumps by default:** `--no-owner --no-privileges`; a checkbox adds owners and
   privileges back (open question 4).
9. **A `SET` of a setting the server doesn't have is skipped and reported** (Task 19, after
   the packaged check): `pg_dump` 17 and later write `SET transaction_timeout = 0;` in every
   dump's preamble, even for an older server, which refuses it. psql prints the error and
   goes on; one transaction stopped there and changed nothing (on Windows, where the bundled
   `pg_dump` is 19, that was every dump of a server older than 17).
   - **What is skipped:** a top-level `SET name = value` or `SET name TO DEFAULT`, with or
     without `LOCAL` or `SESSION` (the parser's `VariableSetStmt` with `VAR_SET_VALUE` or
     `VAR_SET_DEFAULT`), whose name has no dot, when the server doesn't have that setting. A
     dotted name is a custom setting, which the server always takes, so it runs. `SET ROLE`,
     `SET SESSION AUTHORIZATION`, `SET TIME ZONE`, `SET NAMES`, `SET SCHEMA` and `SET XML
     OPTION` come through as their settings (`role`, `timezone`…), which every server has.
     `SET TRANSACTION` and `SET SESSION CHARACTERISTICS` (`VAR_SET_MULTI`), `RESET` and `SET
     CONSTRAINTS` always run as written.
   - **How the server is asked:** `SHOW "name"`, once per name per run (names are
     case-insensitive); `undefined_object` (42704) means it doesn't have it. In a transaction
     it runs under a savepoint. Not `current_setting(name, true)`: its `SELECT` takes a
     snapshot, after which a `SET TRANSACTION ISOLATION LEVEL` fails, and for a setting this
     role can't read it raises 42501 even with `missing_ok`. Any error but 42704 runs the
     `SET` as written.
   - **Reported:** a skipped statement counts as neither run nor failed. The last message
     lists the first 1,000 (line and setting); the end notice names each setting once, with
     its first line and how many more times it was skipped: "Skipped SET transaction_timeout
     (line 15): this server doesn't have that setting." The `sql.file` audit event is
     unchanged.

## Open Questions

None.
