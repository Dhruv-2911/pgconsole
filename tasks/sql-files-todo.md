# Tasks: sql-files

Plan: [sql-files-plan.md](sql-files-plan.md). Spec: [SPEC-sql-files.md](../SPEC-sql-files.md).
Status: **Approved 2026-12-23.**

Commands used below:
- Focused vitest: `pnpm vitest run --exclude '.claude/**' --exclude '**/node_modules/**' <files>`;
  full: the same without files.
- The strict check: `npx tsc --noEmit --strict --target es2022 --module esnext --moduleResolution bundler --types node --skipLibCheck <the task's server files and tests>`.
- No regex in the file reader: `grep -nE 'RegExp|\.(match|matchAll|replace|replaceAll|split|search|test)\(/' server/lib/sql-file/*.ts` prints nothing.
- Packaged app: `pnpm desktop:pack`, then `env -u DBUS_SESSION_BUS_ADDRESS xvfb-run -a pnpm desktop:smoke --exe release/linux-unpacked/pgconsole --out <dir> --pg-port <port>`
  against a scratch PostgreSQL 16 cluster loaded with `seed.sql`; check scripts in the
  scratchpad replace the dialogs in the main process as `smoke.mjs` does.

---

## Task 1: The statement-boundary lexer

**Description:** `server/lib/sql-file/lexer.ts`, character by character, no regex
(decision 5):
- **Pull-based:** `push(text)` adds decoded text, `end()` marks the end of input, `next()`
  returns the next item or `null` when it needs more text. It keeps only text not yet
  returned.
- **Items:**
  - `statement`: its text from the first character that isn't blank or part of a comment
    to the `;` that ends it (the `;` left out), and that first character's line;
  - `psql`: a line beginning with `\` at the start of a statement (after blanks and
    comments): the command name, its arguments and its line;
  - after `startCopyData()`: `copyLine` items (text and line, line end removed) up to a line
    that is exactly `\.`, then `copyEnd`. The data starts on the line after the statement's
    `;`.
- **What it follows:**
  - `'…'` with `''`;
  - `E'…'` with `\'` and `\\` (the `E` not preceded by an identifier character);
  - `"…"` with `""`;
  - dollar quotes `$tag$…$tag$`, tag optional, not starting with a digit, and not after an
    identifier character (so `$1` and `a$b$` aren't quotes);
  - `--` to the line's end, and nested `/* */`;
  - parentheses;
  - `BEGIN ATOMIC` bodies as psql does (open question 1).
  
  A `;` outside all of them ends the statement.
- **Lines:** counted at `\n`, so CRLF works; the reader (Task 3) drops a BOM.
- **Limits:** a statement, psql line or data line longer than the limit (64 MB of text,
  a parameter) is an error naming its line. Input ending inside a quote or comment is an
  error naming where it started; input ending before `\.` is an error naming the `COPY`'s
  line. A last statement without `;` is returned; blanks and comments after it give nothing.

**Acceptance criteria:**
- [x] Tests cover the spec's list:
  - `''` inside quotes, `E'…'` with `\'`, quoted names holding `;` and `""`;
  - dollar quotes with and without tags, and nested different tags; `$1` and `a$b`;
  - `--` comments holding `'` and `;`, nested `/* /* */ */`;
  - `;` inside parentheses (`CREATE RULE … DO INSTEAD (…; …)`);
  - several statements on one line, a statement without a final `;`;
  - CRLF; psql lines; `COPY` data up to `\.`;
  - a `BEGIN ATOMIC … END` function with a `CASE … END` inside.
- [x] Each statement's line is its first character's; comments before it aren't part of
      its text
- [x] A `\` inside a statement is statement text, not a psql line
- [x] The errors above name their lines (the length limit lowered in the test)
- [x] Every test input fed in pieces split at every position, and one character at a time,
      gives the same items as whole
- [x] No regex in `lexer.ts`

**Verification:** `pnpm vitest run --exclude '.claude/**' --exclude '**/node_modules/**' tests/sql-files-lexer.test.ts`;
`npx tsc -b`; the strict check on both files; `pnpm exec eslint server/lib/sql-file/lexer.ts tests/sql-files-lexer.test.ts`;
the regex grep

**Dependencies:** none

**Files:** `server/lib/sql-file/lexer.ts`, `tests/sql-files-lexer.test.ts`

**Scope:** M

---

## Task 2: `COPY` text decoding; real `pg_dump` 16–19 dumps through the lexer and the parser

**Description:**
- `server/lib/sql-file/copy-text.ts`: `decodeCopyLine(text, line, columnCount)` →
  `ImportRow` (`{ row: line, values }`):
  - fields split at tabs; a field that is exactly `\N` is NULL;
  - escapes `\b \f \n \r \t \v \\`, octal `\d` to `\ddd`, `\xh` and `\xhh`, any other
    `\c` as `c`;
  - escapes that give bytes are put together and decoded as UTF-8 (invalid: "Line N:
    COPY data isn't UTF-8 text");
  - a trailing CR is dropped when the file's line ends are CRLF;
  - a wrong field count: "Line N: COPY data has 3 fields; the table has 4 columns".
- `tests/sql-files/objects.sql`: a database with every kind of object in the spec's round
  trip, plus the constructs that stress the lexer:
  - schemas, sequences, serial and identity (`ALWAYS`) columns, a generated column;
  - foreign keys (one self-referencing), views, a materialized view, a partitioned table;
  - plpgsql functions with nested dollar-quote tags, a `BEGIN ATOMIC` function, a
    procedure, triggers, a rule with `DO INSTEAD (…; …)`;
  - enums, domains, arrays, `jsonb`, `bytea`;
  - text with tabs, newlines, backslashes and Unicode; NULLs and empty text; comments.
- `tests/sql-files/make-dumps.sh`: for each installed 16–19, a temporary cluster
  (`initdb`/`pg_ctl` from `/usr/lib/postgresql/<v>/bin`, a temp folder, a free port),
  `objects.sql` loaded as a non-superuser owner, a plain dump with that version's `pg_dump`
  and default options into `tests/sql-files/pg_dump-<v>.sql`, and the cluster removed. Run
  once; the four dumps are committed.
- `tests/sql-files-dumps.test.ts`: each dump through the lexer. Each statement is parsed
  with `parseSql`; for `COPY … FROM stdin` the lexer is switched to `COPY` data and the
  lines are decoded.

**Acceptance criteria:**
- [x] Decoding: each escape, `\N` against `\\N` and an empty field, an octal or `\x` escape
      sequence making one multi-byte character, invalid UTF-8 from escapes and a wrong
      field count (refused with the line), CRLF line ends
- [x] `COPY exp_sample TO STDOUT` (the export's all-types sample, on PGlite) decodes to each
      row's `col::text` values
- [x] Each fixture dump:
  - starts with `\restrict` and ends with `\unrestrict`;
  - every `COPY` block decodes with its table's column count, and to `objects.sql`'s row
    count for that table;
  - every other statement parses with `@libpg-query/parser`, or the test names the ones
    that don't (the evidence for open question 2);
  - read in pieces of 1, 7 and 65,536 characters, gives the same items.
- [x] No regex in `copy-text.ts`

**Verification:** `pnpm vitest run --exclude '.claude/**' --exclude '**/node_modules/**' tests/sql-files-copy.test.ts tests/sql-files-dumps.test.ts`;
`bash tests/sql-files/make-dumps.sh` (local, scratch clusters only); `npx tsc -b`; the
strict check; `pnpm exec eslint server/lib/sql-file/copy-text.ts tests/sql-files-copy.test.ts tests/sql-files-dumps.test.ts`;
the regex grep

**Dependencies:** Task 1

**Files:** `server/lib/sql-file/copy-text.ts`, `tests/sql-files-copy.test.ts`,
`tests/sql-files-dumps.test.ts`, `tests/sql-files/objects.sql`, `tests/sql-files/make-dumps.sh`,
`tests/sql-files/pg_dump-{16,17,18,19}.sql`

**Scope:** M

---

## Checkpoint A: Reading
- [ ] All Checkpoint A items in `plan.md`

---

## Task 3: The runner, tested on PGlite

**Description:**
- `server/lib/sql-file/run.ts`: `runSqlFile({ details, appUser, filePath, mode,
  continueOnError, searchPath, signal, progress, onProgress, checkPermissions, batchLimits,
  maxStatementBytes, maxErrors })` → `{ statements, failed, errors, outcome }`.
- **Reading:** the file as a stream, decoded with `TextDecoder('utf-8', { fatal: true })`
  as it arrives (BOM dropped); invalid UTF-8 stops: "Line N: this file isn't UTF-8 text".
- **The session:**
  - one client (`createClient`); `pg_backend_pid()`;
  - `SET search_path` from the editor's (selected schema, then `public`), as `ExecuteSQL`
    does; a `SET` in the file lasts for the rest of the run;
  - **One transaction:** `BEGIN` first, `COMMIT` at the end.
- **Each statement:**
  1. `detectRequiredPermissions(text)`, then `checkPermissions(permissions)`, which throws
     to stop the run (open questions 2 and 5);
  2. in one transaction, a statement that isn't `transactionSafe` stops before anything
     runs: "Line 40: VACUUM can't run inside a transaction. Choose 'Each statement on its
     own'." (open question 4);
  3. `client.unsafe(text)`;
  4. an error is recorded as `{ line, message }`, the line moved down by Postgres's
     position inside the statement when it gives one. In one transaction: `ROLLBACK` and
     stop; otherwise stop, or continue when asked.
- **psql lines:** `\restrict` and `\unrestrict` are skipped; any other stops: "Line 12:
  \connect isn't supported. Run the file on the database it's for, without its \connect
  lines."
- **`COPY … FROM stdin`:**
  - from the raw `CopyStmt`: the relation and column list; any option but `FORMAT text`
    stops the run, as does `COPY … TO stdout` (open question 13);
  - the columns' types from the catalog by `'<table>'::regclass`: the listed columns, or
    every non-generated column in order; an `ALWAYS` identity column gives `OVERRIDING
    SYSTEM VALUE`;
  - lines decoded (Task 2) and loaded with `inBatches` + `insertSql`, a savepoint per
    batch, `findBadRow` with "Line"; in "Each statement on its own" as open question 3.
- **`import-file.ts`:** export `insertSql`, and `findBadRow` with a label parameter
  (`Row` by default, so the import's messages don't change).
- **Cancel:**
  - checked between statements and between `COPY` batches;
  - a running statement gets `pg_cancel_backend(pid)` from a second connection, and the
    session is closed after a second;
  - one transaction rolls back; statement by statement, what ran stays.
- **Progress:** statements run, failed, bytes read and the current line, at most twice a
  second. **Errors:** the first 1,000 (a parameter) are kept; the count is exact.

**Acceptance criteria:**
- [x] One transaction: every statement of an ordinary file runs; with statement 3 failing,
      nothing is changed and the error names statement 3's line (plus the position's)
- [x] Each statement on its own: stop at the first error keeps what ran; continue past
      errors gives the counts and every error with its line; the kept errors stop at the
      limit (lowered) while the count goes on
- [x] One transaction refuses `VACUUM`, `CREATE INDEX CONCURRENTLY`, `BEGIN` and `COMMIT`
      when reached, with nothing changed. Statement by statement, the file's own
      `BEGIN … COMMIT` and `BEGIN … ROLLBACK` work.
- [x] `\restrict`/`\unrestrict` are skipped; `\connect` stops with the spec's message and line
- [x] `COPY`:
  - with and without a column list; NULL and empty text;
  - an `ALWAYS` identity column keeps the file's ids; a generated column is left out;
  - a bad value gives "Line 7, column "amount": …", and in one transaction nothing
    changes;
  - a CSV `COPY` and a `COPY … TO STDOUT` are refused with their lines;
  - `COPY` is all or nothing statement by statement (open question 3).
- [x] Permissions:
  - a callback refusing `ddl` stops the run at the first DDL statement, before it runs;
  - `COPY` asks for `write`;
  - a statement the parser can't parse follows open question 2.
- [x] The editor's schema is on the `search_path`; a `SET search_path` in the file holds for
      the following statements
- [x] Cancel between statements and between `COPY` batches: one transaction changes
      nothing; statement by statement, what ran stays
- [x] Invalid UTF-8 and an over-long statement (limit lowered) stop with their lines
- [x] `tests/import-file.test.ts` passes unchanged

**Verification:** `pnpm vitest run --exclude '.claude/**' --exclude '**/node_modules/**' tests/sql-files-run.test.ts tests/import-file.test.ts`;
`npx tsc -b`; the strict check; `pnpm exec eslint server/lib/sql-file/run.ts server/lib/import-file.ts tests/sql-files-run.test.ts`;
the regex grep

**Dependencies:** Tasks 1, 2

**Files:** `server/lib/sql-file/run.ts`, `server/lib/import-file.ts`, `tests/sql-files-run.test.ts`

**Scope:** L (the module's core)

---

## Task 4: Round trip with `pg_dump` 16–19, cancel and scale, on scratch clusters

**Description:**
- `tests/pg-cluster.ts`: starts a temporary cluster of an installed version (`initdb` and
  `pg_ctl` from `/usr/lib/postgresql/<v>/bin`, trust auth, a free port, the socket in the
  test's temp folder) and stops and removes it. It is shared with data-migration (see the
  plan).
- `tests/sql-files-roundtrip.test.ts`, run only with `PGCONSOLE_PG_DUMP_TEST=1`, once per
  installed version 16–19 (others skipped):
  1. `objects.sql` loaded into `src` as a non-superuser;
  2. a plain dump with that version's `pg_dump`;
  3. `runSqlFile` into an empty `dst`, in each mode;
  4. `pg_dump --schema-only` of `src` and `dst` compared (without the `\restrict` keys),
     and every table's rows compared as sorted `::text`.

  The committed fixture dumps (Task 2) run the same way. A file holding `SELECT
  pg_sleep(30)` is cancelled after a second.
- `tests/sql-files.scale.test.ts`, run only with `PGCONSOLE_SCALE_TEST=1` and
  `PGCONSOLE_SCALE_PG_PORT`: a child process writes a 1 GB dump (a `CREATE TABLE` and
  `COPY … FROM stdin` with 10,000,000 rows of mixed types); `runSqlFile` in one
  transaction; this process's RSS measured; time and rows reported.

**Acceptance criteria:**
- [x] For each of `pg_dump` 16, 17, 18 and 19: the dump runs into an empty database in both
      modes, with the same schema dump and the same rows
- [x] Cancel of a running `pg_sleep(30)` returns within a second. In one transaction
      nothing is changed; statement by statement the earlier statements stay; the session
      is gone from `pg_stat_activity`.
- [x] Scale: the 1 GB file runs with RSS growth under 200 MB, and all 10,000,000 rows arrive
- [x] No system cluster is touched; every temporary cluster is stopped and removed, also
      when a test fails

**Verification:**
- `PGCONSOLE_PG_DUMP_TEST=1 pnpm vitest run --exclude '.claude/**' --exclude '**/node_modules/**' tests/sql-files-roundtrip.test.ts`
- `PGCONSOLE_SCALE_TEST=1 PGCONSOLE_SCALE_PG_PORT=<port> pnpm vitest run --exclude '.claude/**' --exclude '**/node_modules/**' tests/sql-files.scale.test.ts`
  against a scratch PG16 cluster
- The full vitest suite (the opt-in tests skip); `npx tsc -b`; the strict check;
  `pnpm exec eslint tests/pg-cluster.ts tests/sql-files-roundtrip.test.ts tests/sql-files.scale.test.ts`

**Dependencies:** Task 3

**Files:** `tests/pg-cluster.ts`, `tests/sql-files-roundtrip.test.ts`, `tests/sql-files.scale.test.ts`

**Scope:** M

---

## Task 5: `RunSqlFile`, run tokens and the `sql.file` audit

**Description:**
- `proto/query.proto`: `rpc RunSqlFile(RunSqlFileRequest) returns (stream
  RunSqlFileResponse)`.
  - **Request:** `connection_id`, `file_token`, `mode` (`transaction` | `statements`),
    `continue_on_error`, `search_path`.
  - **Response:** `statements`, `failed`, `bytes_read`, `line`; the last message has
    `done`, `outcome` (`completed` | `failed`) and up to 1,000 `errors` (`line`,
    `message`).
  
  Then `pnpm gen`.
- `server/lib/export-file.ts`: `set/getSqlFileRegistry`, a third registry (30 minutes; the
  run takes the token).
- `server/lib/audit.ts`: `auditSqlFile` (`sql.file`): file name, mode, statements run and
  failed, outcome (`completed` | `failed` | `cancelled`), error.
- `server/services/query-service.ts`: the handler, in the shape of `importFromFile`:
  1. refused without the registry;
  2. the mode is checked;
  3. the token is taken;
  4. `checkPermissions` calls `requirePermissions(user, id, permissions, 'run a SQL
     file')`;
  5. progress is streamed;
  6. Cancel maps to `Code.Canceled`;
  7. one audit event in `finally`.
  
  `toAuditLogEntry` gives `sql.file` a summary (`run <file> (<mode>)`).

**Acceptance criteria:**
- [x] Through the RPC (PGlite): progress, then the final counts and errors, for both modes
- [x] The token works once; unknown, expired, export and import tokens are refused; without
      the registry the RPC is refused
- [x] An IAM denial (TOML config, as the export tests do) stops the run at the first
      statement needing the missing permission, before it runs
- [x] Completed, failed and cancelled runs each leave one `sql.file` event with their fields;
      the audit RPC shows them

**Verification:** `pnpm gen`; `pnpm vitest run --exclude '.claude/**' --exclude '**/node_modules/**' tests/sql-files-rpc.test.ts`;
`pnpm build`; `pnpm test:api`; `npx tsc -b`; the strict check;
`pnpm exec eslint server/lib/export-file.ts server/lib/audit.ts server/services/query-service.ts tests/sql-files-rpc.test.ts`

**Dependencies:** Task 3

**Files:** `proto/query.proto`, `server/lib/export-file.ts`, `server/lib/audit.ts`,
`server/services/query-service.ts`, `tests/sql-files-rpc.test.ts`

**Scope:** M

---

## Checkpoint B: Running
- [ ] All Checkpoint B items in `plan.md`

---

## Task 6: Finding `pg_dump` (`pg-tools.ts`)

**Description:** `server/lib/pg-tools.ts`:
- `findPgDump({ serverMajor, settingsPath, bundledPath, platform, env, roots })` →
  `{ path, version, major }`.
- **Candidates, in the spec's order:**
  1. the Settings path;
  2. the bundled one;
  3. installed ones: Linux `/usr/lib/postgresql/*/bin/pg_dump` and `PATH`; Windows
     `%ProgramFiles%\PostgreSQL\*\bin\pg_dump.exe` and `PATH`.

  `roots` stand in for these folders in tests. Paths are resolved and duplicates dropped;
  a `PATH` entry that resolves to Debian's `pg_wrapper` is skipped.
- **Versions:** `--version` run once per path and mtime (cached, a 5-second timeout); the
  major read from `pg_dump (PostgreSQL) 19.1 …`.
- **The choice:** the newest with a major at least the server's; a Settings path wins when
  it fits (open question 10).
- **None fits:** "Dumping PostgreSQL 19 needs pg_dump 19 or newer.", followed by the spec's
  Ubuntu/Debian commands (Linux) and "Or choose a pg_dump in Settings."
- `serverMajor(client)` from `server_version_num` (≥ 10: ÷ 10000; 9.x: ÷ 100).

**Acceptance criteria (fake `pg_dump` scripts in temp folders; skipped on Windows):**
- [x] The newest suitable one is chosen across bundled and installed; an older one than the
      server is never chosen
- [x] None suitable, and none at all, give the message with the server's version and the
      commands
- [x] A suitable Settings path wins over a newer installed one; one too old falls back
- [x] `--version` runs once per path, and again after the file's mtime changes
- [x] `pg_wrapper` on `PATH` is skipped
- [x] The real installed `pg_dump` 16–19 are found here, each with its major (skipped when
      not installed)

**Verification:** `pnpm vitest run --exclude '.claude/**' --exclude '**/node_modules/**' tests/sql-files-pg-tools.test.ts`;
`npx tsc -b`; the strict check; `pnpm exec eslint server/lib/pg-tools.ts tests/sql-files-pg-tools.test.ts`

**Dependencies:** none

**Files:** `server/lib/pg-tools.ts`, `tests/sql-files-pg-tools.test.ts`

**Scope:** M

---

## Task 7: Dumps (`dump-file.ts`), `DumpToFile` and the `data.dump` audit

**Description:**
- `server/lib/dump-file.ts`: `dumpToFile({ details, appUser, filePath, scope, content,
  ownersAndPrivileges, clean, inserts, signal, onProgress, pgDump })`:
  1. the server's major, then `findPgDump`;
  2. the arguments in the spec's order, with `--schema="<name>"` or
     `--table="<schema>"."<table>"`, each name double-quoted with `"` doubled, so pattern
     characters stay literal;
  3. the environment as in the plan's decision (every `PG*` removed, then ours;
     `PGSSLROOTCERT=system` with `verify-full`, open question 12);
  4. `spawn` without a shell;
  5. `--verbose` lines on stderr give the object being dumped ("Dumping public.orders");
     the last 20 lines of stderr are kept;
  6. exit 0 renames `<file>.part` to the file. Anything else deletes it and fails with
     `pg_dump`'s last lines; Cancel kills the process, waits for it and deletes the `.part`.
- `proto/query.proto`: `rpc DumpToFile(DumpToFileRequest) returns (stream
  DumpToFileResponse)`.
  - **Request:** `connection_id`, `file_token`, `scope` (`database` | `schema` | `table`),
    `schema`, `table`, `content` (`structure_and_data` | `structure` | `data`),
    `owners_and_privileges`, `clean`, `inserts`.
  - **Response:** `current`; the last message has `done`, `file_name` and `size`.
  
  Then `pnpm gen`.
- `server/lib/audit.ts`: `auditDump` (`data.dump`): scope (with the names), content, file
  name, size, outcome, error.
- `query-service.ts`: the handler takes a Save-dialog token from the export registry, needs
  `read` and `export`, streams progress, maps Cancel, and audits in `finally`.
  `toAuditLogEntry` gives `data.dump` a summary.

**Acceptance criteria:**
- [x] Fake `pg_dump` (records its arguments and environment; skipped on Windows):
  - each option combination gives the spec's arguments;
  - schema and table names with `"`, `*`, `?`, `.` and capitals are quoted literally;
  - the password is in the environment and nowhere in the arguments;
  - inherited `PGSERVICE`/`PGPASSFILE` don't reach it.
- [x] Failure: the message holds `pg_dump`'s last lines, there's no `.part`, and an existing
      file at the path is untouched
- [x] Cancel: the process is gone, there's no `.part`, and the RPC ends `Canceled`
- [x] Tokens, the missing registry and IAM (`read` + `export`) as for `ExportToFile`; each
      completed, failed and cancelled dump leaves one `data.dump` event
- [x] Scratch cluster (`PGCONSOLE_PG_DUMP_TEST=1`, `tests/pg-cluster.ts`):
  - each scope × content, made with the installed `pg_dump`, runs back with `runSqlFile`
    into an empty database (data only after the structure only, open question 11), with the
    same schema dump and rows;
  - **Owners and privileges** adds `OWNER TO` and `GRANT`;
  - **Clean** runs twice into the same database;
  - **Inserts** writes `INSERT`s of up to 1,000 rows.

**Verification:** `pnpm gen`; `pnpm vitest run --exclude '.claude/**' --exclude '**/node_modules/**' tests/sql-files-dump.test.ts`;
the same with `PGCONSOLE_PG_DUMP_TEST=1`; `pnpm build`; `pnpm test:api`; `npx tsc -b`; the
strict check; `pnpm exec eslint server/lib/dump-file.ts server/lib/audit.ts server/services/query-service.ts tests/sql-files-dump.test.ts`;
the packaged-app check of Checkpoint C

**Dependencies:** Tasks 4 (the cluster helper, the runner for round trips), 5 (the RPC
files, in order), 6

**Files:** `server/lib/dump-file.ts`, `proto/query.proto`, `server/lib/audit.ts`,
`server/services/query-service.ts`, `tests/sql-files-dump.test.ts`

**Scope:** L

---

## Checkpoint C: Dumping
- [ ] All Checkpoint C items in `plan.md`

---

## Task 8: Windows: fetching and checking `pg_dump` 19

**Before:** the pinned URL and its SHA-256 (open question 16).

**Description:**
- `scripts/pg-windows.json`: the PostgreSQL version, the zip's URL and SHA-256, the files to
  take from the zip (`pg_dump.exe` and its DLLs, paths inside the zip), and the licence
  files. For each LGPL DLL it also holds the link to its exact source release (decision 7).
- `scripts/fetch-pg-windows.mjs`:
  - downloads the zip into a cache folder, reusing a cached zip whose SHA-256 matches;
  - refuses a SHA-256 mismatch (nothing extracted);
  - extracts the listed files with `fflate` into `build/pg-win/bin` and the licences into
    `build/pg-win/licenses`;
  - licence texts the zip doesn't hold come from `build/pg-licenses/` (committed: the
    PostgreSQL `COPYRIGHT`, OpenSSL's Apache-2.0, zlib, lz4, zstd, the LGPL, and a README
    with the source links).
- `scripts/check-pg-windows-deps.mjs`: `dumpbin /dependents` (found through `vswhere`) on
  `pg_dump.exe` and every bundled DLL. Every import must be in `bin` or in an allowlist of
  Windows DLLs (`KERNEL32`, `ADVAPI32`, `WS2_32`, `SHELL32`, `USER32`, `CRYPT32`, `bcrypt`,
  `Secur32`, `WLDAP32`, `ucrtbase`, `api-ms-win-*`…). System32's contents aren't the
  reference: the runner has the VC++ runtime installed there.
- `.gitignore`: `build/pg-win/` and the cache folder.

**Acceptance criteria:**
- [x] The fetch script, against a zip the test builds and serves from a local HTTP server:
  - a SHA-256 mismatch is refused and nothing is extracted;
  - with the right hash, exactly the listed files and licences arrive;
  - a cached zip with the right hash isn't downloaded again.
- [x] The check script, on recorded `dumpbin` output: passes when every import is bundled
      or allowed; fails naming the missing DLL and what imports it
- [x] No test downloads anything

**Verification:** `pnpm vitest run --exclude '.claude/**' --exclude '**/node_modules/**' tests/desktop-pg-windows.test.ts`;
`pnpm exec eslint scripts/fetch-pg-windows.mjs scripts/check-pg-windows-deps.mjs tests/desktop-pg-windows.test.ts`

**Dependencies:** none

**Files:** `scripts/pg-windows.json`, `scripts/fetch-pg-windows.mjs`,
`scripts/check-pg-windows-deps.mjs`, `build/pg-licenses/`, `.gitignore`,
`tests/desktop-pg-windows.test.ts`

**Scope:** M

---

## Task 9: Windows: `pg_dump` in the installer and the release workflow

**Description:**
- `electron-builder.config.cjs`: `win.extraResources: [{ from: 'build/pg-win', to: 'pg' }]`.
- `.github/workflows/release.yml`, Windows job:
  - cache the zip (`actions/cache`, pinned by SHA like the other actions);
  - `node scripts/fetch-pg-windows.mjs` before `pnpm desktop:pack:win`;
  - `node scripts/check-pg-windows-deps.mjs build/pg-win/bin`;
  - after the silent install:
    - `resources\pg\bin\pg_dump.exe --version` from the install folder prints 19;
    - the licence files are present;
    - the installer's size is printed.
- Push; a dry run.

**Acceptance criteria:**
- [x] A dry run is green on Windows: the dependency check passes, the installed
      `pg_dump.exe --version` prints `pg_dump (PostgreSQL) 19.…`, and the licences are in
      `resources\pg\licenses`
- [x] The Linux job and the update test are unchanged and green
- [x] The installer's growth is reported (estimate 15–20 MB)

**Verification:** the dry run's job logs (`gh run view --log`)

**Dependencies:** Task 8

**Files:** `electron-builder.config.cjs`, `.github/workflows/release.yml`

**Scope:** M

---

## Task 10: Linux: the `.deb` recommends `postgresql-client`

**Description:**
- `electron-builder.config.cjs`: `deb.recommends: ['postgresql-client']`.
- `.github/workflows/release.yml`, Linux job: `dpkg-deb -f "$DEB" Recommends` must be
  `postgresql-client`. `check-deb.sh` keeps `--no-install-recommends`, so the clean
  containers still prove the app's own `Depends`.

**Acceptance criteria:**
- [x] Locally, `pnpm desktop:pack:deb`, then `dpkg-deb -f release/pgconsole_*_amd64.deb
      Recommends` prints `postgresql-client`
- [x] A dry run is green on Linux with the new check, and `check-deb.sh` passes on all three
      images

**Verification:** `pnpm desktop:pack:deb && dpkg-deb -f release/pgconsole_*_amd64.deb Recommends`;
`tests/desktop-smoke/check-deb.sh release/pgconsole_*_amd64.deb`; the dry run

**Dependencies:** none (after Task 9, which edits the same two files)

**Files:** `electron-builder.config.cjs`, `.github/workflows/release.yml`

**Scope:** S

---

## Checkpoint D: Packaging
- [ ] All Checkpoint D items in `plan.md`

---

## Task 11: Editor files in the main process

**Description:**
- `desktop/sql-file-io.ts` (no Electron):
  - `readSqlFile(path)`:
    - refuses over 2 MB ("Use File → Run SQL File… for files over 2 MB") and not UTF-8
      ("orders.sql isn't UTF-8 text");
    - notes the line endings (open question 9) and BOM;
    - returns `{ text (LF), eol, bom, mtimeMs, size }`.
  - `writeSqlFile(path, text, { eol, bom })`: writes `<file>.part` with the file's line
    endings and BOM, renames it over the file, and returns the new `mtimeMs` and `size`.
  - `changedOnDisk(path, expected)` compares mtime and size.
  - `ChosenFiles`: the paths chosen in an Open or Save dialog, kept in `sql-files.json` in
    the data folder (written atomically).
- `desktop/sql-files.ts`: IPC handlers, each refused unless the sender is the app's page
  (`fromAppPage`):
  - **Open:** the Open dialog (`.sql`, then all files) → the file record and text, a
    refusal message, or `null`;
  - **Save:** the path must be in the chosen list. If the file changed on disk, a message
    box asks **Overwrite**, **Save As…** or **Cancel** first.
  - **Save As:** the Save dialog with the suggested name, the path added to the list.
- Channels in `desktop/export-channels.ts`; `openSqlFile()`, `saveSqlFile(file, text)` and
  `saveSqlFileAs(suggestedName, text, file?)` in `desktop/preload.ts` and
  `src/lib/desktop.ts`; registered in `desktop/main.ts`.

**Acceptance criteria:**
- [x] Unit:
  - LF, CRLF, mixed, BOM and no-BOM files come back byte for byte apart from the edit;
  - the 2 MB + 1 byte and invalid-UTF-8 files are refused with their messages;
  - no `.part` is left;
  - a write to a path that isn't chosen is refused and the file is untouched;
  - the list survives a new instance;
  - a change in mtime or size is detected.
- [x] In the packaged app (dialogs replaced), from the page's console:
  - open, save and save-as work;
  - a path not chosen is refused;
  - a file changed on disk shows the message box with the three buttons (recorded);
  - a closed dialog gives `null`.
- [x] The preload adds only these three functions

**Verification:** `pnpm vitest run --exclude '.claude/**' --exclude '**/node_modules/**' tests/desktop-sql-files.test.ts`;
`npx tsc -b`; `pnpm exec eslint desktop/sql-file-io.ts desktop/sql-files.ts desktop/export-channels.ts desktop/preload.ts desktop/main.ts src/lib/desktop.ts tests/desktop-sql-files.test.ts`;
`pnpm desktop:pack` and a bridge check script under `xvfb-run`

**Dependencies:** none

**Files:** `desktop/sql-file-io.ts`, `desktop/sql-files.ts`, `desktop/export-channels.ts`,
`desktop/preload.ts`, `src/lib/desktop.ts`, `desktop/main.ts`, `tests/desktop-sql-files.test.ts`

**Scope:** M (small changes in several files)

---

## Task 12: Run tokens and the bundled `pg_dump` path to the backend

**Description:**
- `desktop/sql-files.ts`: `chooseSqlFile()` shows the Open dialog (`.sql`, then all files).
  It stats the file, gives the backend its path as an `sql-file` message (`giveToBackend`,
  acknowledged as `sql-file-added`), and returns `{ token, fileName, size }`.
- `desktop/export-file.ts`: `giveToBackend` takes `sql-file` too.
- `desktop/main.ts`, `desktop/backend.ts`: on Windows, when
  `<resources>/pg/bin/pg_dump.exe` exists, its path goes in the `init` message.
- `server/lib/settings/desktop.ts`:
  - `parseInit` accepts an optional absolute `pgDump` path;
  - `ChosenFileMessage` gains `sql-file`.
- `server/index.ts`: the `sql-file` registry fed from those messages; the bundled path
  handed to the dump handler.
- `chooseSqlFile()` in `desktop/preload.ts` and `src/lib/desktop.ts`.

**Acceptance criteria:**
- [x] Unit:
  - `init` with and without `pgDump` (a relative path refused);
  - `sql-file` messages go to their own registry only and are acknowledged in kind;
  - an `import-file` token doesn't run a file.
- [x] In the packaged app, from the page's console: `chooseSqlFile()` → `RunSqlFile` runs the
      file; the token is then refused; a closed dialog gives `null`

**Verification:** `pnpm vitest run --exclude '.claude/**' --exclude '**/node_modules/**' tests/desktop-backend.test.ts`;
`npx tsc -b`; the strict check; lint on the touched files; `pnpm desktop:pack` and the bridge
check script

**Dependencies:** Tasks 5, 6, 11

**Files:** `desktop/sql-files.ts`, `desktop/export-file.ts`, `desktop/backend.ts`,
`desktop/main.ts`, `desktop/preload.ts`, `src/lib/desktop.ts`,
`server/lib/settings/desktop.ts`, `server/index.ts`, `tests/desktop-backend.test.ts`

**Scope:** M (small changes in many files)

---

**Done (09e48ad):** unit tests in `tests/desktop-backend.test.ts`. In the packaged app,
`chooseSqlFile()` → `RunSqlFile` ran through the Run dialog; a closed Open dialog opens nothing.
The token refusal is covered by the unit tests.

---

## Checkpoint E: Bridge
- [ ] All Checkpoint E items in `plan.md`

---

## Task 13: The File menu

**Description:**
- `desktop/menu.ts`: File gains the following before **Settings…**, each with an `id`:
  - **Open…** (Ctrl+O), **Save** (Ctrl+S), **Save As…** (Ctrl+Shift+S);
  - **Run SQL File…** and **Dump SQL File…**.
  
  Each sends its command to the page over one channel, as **Settings…** does.
- `desktop/main.ts`: a `setDatabaseOpen(open)` IPC from the page enables or greys out the
  five items (open question 6); they start greyed out.
- `onFileCommand(callback)` and `setDatabaseOpen(open)` in `desktop/preload.ts` and
  `src/lib/desktop.ts`; the channels in `desktop/export-channels.ts`.

**Acceptance criteria:**
- [x] `tests/desktop-menu.test.ts`: the File items in order with their accelerators; each
      click sends its command; the items start greyed out
- [x] In the packaged app: the items follow `setDatabaseOpen`; a click reaches the page's
      callback

**Verification:** `pnpm vitest run --exclude '.claude/**' --exclude '**/node_modules/**' tests/desktop-menu.test.ts`;
`npx tsc -b`; `pnpm exec eslint desktop/menu.ts desktop/main.ts desktop/preload.ts desktop/export-channels.ts src/lib/desktop.ts tests/desktop-menu.test.ts`

**Dependencies:** Task 11

**Files:** `desktop/menu.ts`, `desktop/main.ts`, `desktop/export-channels.ts`,
`desktop/preload.ts`, `src/lib/desktop.ts`, `tests/desktop-menu.test.ts`

**Scope:** S

---

## Task 14: Tabs tied to files

**Description:**
- `useEditorTabs.ts`: `QueryTab` gains `file?: { path, name, eol, bom, mtimeMs, size,
  savedHash }`, kept in the page's storage with the tab. It also gains a way to create a
  tab with a file, and to set a tab's file and name.
- `src/lib/sql-file-tabs.ts` (pure): `textHash(text)` (53-bit) and `isDirty(tab)`.
- `EditorTabs.tsx`: a file tab's title is the file's name, with **●** while dirty; hovering
  it shows the path.
- **Closing:** a dirty file tab asks **Save**, **Don't Save** or **Cancel**; Close Others,
  Close to the Right and Close All ask for each (open question 7).
- `SQLEditorLayout.tsx`:
  - calls `setDatabaseOpen(true)` while a database is open (false when it unmounts);
  - **Open** opens a new tab of the current database with the file (or switches to it,
    open question 8); a refused file shows its message;
  - **Save** saves the active query tab (Save As without a file); **Save As** saves to a
    new file, and the tab follows it;
  - both update `file` and `savedHash`;
  - on other tab types the commands do nothing.

**Acceptance criteria:**
- [x] Unit: the hash and `isDirty` (edit, edit back, saved); a tab stored and read back keeps
      its file
- [x] UI check in the packaged app (dialogs replaced):
  - open a CRLF file with a BOM: the tab has the file's name and the path on hover;
  - edit: ● appears; Ctrl+S: ● goes and the file's bytes keep CRLF and the BOM;
  - Save As: the tab follows the new file;
  - closing a dirty tab asks, and each answer does what it says;
  - a file changed on disk asks before saving;
  - quit and relaunch: the tab, its file and ● come back;
  - a 2 MB + 1 byte file is refused with its message.

**Verification:** `pnpm vitest run --exclude '.claude/**' --exclude '**/node_modules/**' tests/sql-file-tabs.test.ts`;
`pnpm build`; `npx tsc -b`; lint on the touched files; the UI check script against the
packaged app

**Dependencies:** Tasks 11, 13

**Files:** `src/components/sql-editor/hooks/useEditorTabs.ts`, `src/lib/sql-file-tabs.ts`,
`src/components/sql-editor/EditorTabs.tsx`, `src/components/sql-editor/SQLEditorLayout.tsx`,
`tests/sql-file-tabs.test.ts`

**Scope:** L

---

## Checkpoint F: Editor files
- [ ] All Checkpoint F items in `plan.md`

---

## Task 15: Run SQL File: dialog, progress, Show Errors

**Description:**
- `src/hooks/useQuery.ts`: `runSqlFile()` runs the streaming RPC with an `AbortController`
  and reports progress, the result or the error.
- `RunSqlFileDialog.tsx`:
  - shows the file's name and size and the database it will run on;
  - **One transaction** (default) or **Each statement on its own**, with **Stop at the
    first error** (default) or **Continue past errors**;
  - **Run** starts the run with the editor's search path.
- `SQLEditorLayout.tsx`: the Run SQL File command calls `chooseSqlFile()` and opens the
  dialog.
- **Notices** (one toast updated in place, as the import's):
  - while running: "Running orders.sql on app: 1,204 statements, 35%" with **Cancel**;
  - at the end: "Ran 1,234 statements on app; 2 failed" (in one transaction, a failure
    says nothing was changed), with **Show Errors**, a dialog listing each error's line
    and message;
  - a failure's notice stays until dismissed.
  
  The database's schema queries are refreshed after a run.

**Acceptance criteria:**
- [x] UI check in the packaged app against the scratch cluster:
  - a file runs in each mode;
  - a failing statement in one transaction changes nothing, and Show Errors lists it with
    its line;
  - continue past errors lists each error;
  - Cancel on a long file stops within a second;
  - the object tree shows tables the file created.
- [x] Every control has an accessible name

**Verification:** `pnpm build`; `npx tsc -b`; lint on the touched files; the UI check script

**Dependencies:** Tasks 5, 12, 13

**Files:** `src/components/sql-editor/RunSqlFileDialog.tsx`, `src/hooks/useQuery.ts`,
`src/components/sql-editor/SQLEditorLayout.tsx`

**Scope:** M

---

**Done (634b8f5):** the packaged check
(`check-run-dump.mjs`, 16/16, alpha cluster PG 16.16) covered these cases:
- both modes: `setup.sql` ran (5 statements; the tree shows `t_ok` and `v_ok`);
- in one transaction, line 3 `1 / 0` changed nothing, and Show Errors lists "Line 3: division
  by zero";
- continuing past errors gives "Ran 4 statements on pgc_files; 2 failed", with lines 3 and 5
  listed; stopping at the first error keeps row 1;
- Cancel during `pg_sleep(30)` took 973 ms in one transaction (rolled back) and 1,033 ms
  statement by statement (`t_sleep` kept).

---

## Task 16: Dump SQL File: dialog, the File menu and a table's context menu

**Description:**
- `src/hooks/useQuery.ts`: `dumpToFile()`, streaming, with an `AbortController`.
- `DumpSqlFileDialog.tsx`:
  - **What:** from the File menu, the current database or its selected schema; from a
    table, that table;
  - **Structure and Data** (default), **Structure Only** or **Data Only**;
  - checkboxes for owners and privileges (off, decision 8), **Clean** and **Inserts**;
  - **Dump…** calls `chooseExportFile({ defaultName, format: 'sql' })`; the default name
    is `<database|schema|schema_table>_<date>.sql`.
- **Notices:** "Dumping public.orders" with **Cancel**; then "Dumped app to app_2026-12-23.sql
  (12.3 MB)" with **Show in Folder** (`showInFolder(token)`); or the error with `pg_dump`'s
  lines, or the not-found message.
- `ObjectTree.tsx` and `ObjectSidebar.tsx`: **Dump SQL File…** in a table's context menu, as
  an `onDump` callback passed only in the desktop app with `read` and `export` (gating
  pattern 2). `SQLEditorLayout.tsx` handles the Dump SQL File command.

**Acceptance criteria:**
- [x] UI check in the packaged app:
  - a database, a schema and a table each dump with the chosen content;
  - Show in Folder shows the file;
  - Cancel leaves no file;
  - a forced "no pg_dump" (a scratch `PATH` with no `pg_dump`) shows the message with the
    version and commands.
- [x] Views, functions and the browser version have no Dump SQL File…; nor does a user
      without `export`
- [x] Every control has an accessible name

**Verification:** `pnpm build`; `npx tsc -b`; lint on the touched files; the UI check script

**Dependencies:** Tasks 7, 13

**Files:** `src/components/sql-editor/DumpSqlFileDialog.tsx`, `src/hooks/useQuery.ts`,
`src/components/sql-editor/ObjectTree.tsx`, `src/components/sql-editor/ObjectSidebar.tsx`,
`src/components/sql-editor/SQLEditorLayout.tsx`

**Scope:** M

---

**Done (4e21248):** the packaged check covered these cases:
- the database (Structure and Data, `pg_dump` 19.0, no OWNER TO or GRANT), then Show in Folder;
- the public schema (Structure Only; Inserts greyed out);
- `public.t_ok` from its context menu (Data Only with Inserts: multi-row INSERTs, no COPY,
  Clean greyed out);
- `v_ok`'s menu has no Dump SQL File…;
- Cancel on `perf_big` (362 MB) removed its `.part`.

Functions and the browser version get no `onDump` (`objectType === 'table'`, desktop only).
The "no suitable pg_dump" message is covered by `tests/pg-tools.test.ts`: the packaged app
always finds `/usr/lib/postgresql/16–19` here.

---

## Task 17: The `pg_dump` path in Settings

**Description:**
- `server/lib/settings/store.ts`: an optional `pg_dump_path` (missing in older files means
  none) and `getPgDumpPath()`.
- `proto/settings.proto` and `server/services/settings-service.ts`:
  - `GetPgDumpPath` returns the path and its version;
  - `SavePgDumpPath` runs `--version` first and refuses a file that isn't a `pg_dump`;
    empty clears it.

  Then `pnpm gen`.
- `query-service.ts`: `DumpToFile` passes `getPgDumpPath()` to `findPgDump`.
- `src/components/settings/ToolsSection.tsx` in `src/pages/Settings.tsx` (settings mode
  only): a **pg_dump** text field, **Save**, and the version found or the error (open
  question 10).

**Acceptance criteria:**
- [x] RPC tests:
  - a fake `pg_dump` saves and reports its version;
  - a file that isn't one, and a missing file, are refused;
  - empty clears;
  - the value survives a reload of the store;
  - an older `settings.json` without the field loads.
- [x] A suitable Settings path is the one `DumpToFile` uses (fake scripts)
- [x] UI check in the packaged app: save a path, see its version, dump with it

**Verification:** `pnpm gen`; `pnpm vitest run --exclude '.claude/**' --exclude '**/node_modules/**' tests/settings-service.test.ts tests/settings-store.test.ts tests/sql-files-dump.test.ts`;
`pnpm build`; `pnpm test:api`; `npx tsc -b`; the strict check; lint on the touched files

**Dependencies:** Task 6 (and Task 7 for the handler)

**Files:** `server/lib/settings/store.ts`, `proto/settings.proto`,
`server/services/settings-service.ts`, `server/services/query-service.ts`,
`src/components/settings/ToolsSection.tsx`, `src/pages/Settings.tsx`,
`tests/settings-service.test.ts`

**Scope:** M

---

**Done (08e3350, 04eb0ca):** in the packaged app:
- `/bin/true` is refused ("isn't pg_dump: it didn't answer --version as pg_dump does");
- `/usr/lib/postgresql/17/bin/pg_dump` saves, shows "pg_dump 17.12" and is written to
  `settings.json`; a table dump then says "Dumped by pg_dump version 17.12";
- emptying the field clears it.

04eb0ca makes `SavePgDumpPath` desktop-only (the browser version of settings mode mustn't run
a program it names), with a test. CI 51308697764 is green.

---

## Checkpoint G: UI
- [ ] All Checkpoint G items in `plan.md`

---

## Task 18: Smoke checks on both systems, docs; dry runs

**Description:**
- `tests/desktop-smoke/seed.sql`: a second, empty database `pgc_restore` owned by
  `pgc_user`.
- `tests/desktop-smoke/smoke.mjs` (dialogs replaced in the main process):
  1. **File → Open…** a CRLF file with a BOM, written by the test: the tab has the file's
     name. Edit it (●), Ctrl+S: the bytes keep CRLF and the BOM, and ● goes.
  2. **File → Dump SQL File…** of `pgc_smoke` (Structure and Data): the notice names the
     file and its size, and **Show in Folder** shows it. The file says it was dumped by
     `pg_dump` 19 on Windows (the bundled one, while the runner also has 17 installed) and
     16 on Linux.
  3. Switch to `pgc_restore` and use **File → Run SQL File…** on that dump (one
     transaction): "Ran N statements on pgc_restore; 0 failed". Each table's rows are
     compared with `pgc_smoke`'s through queries in the app (an `md5` of the ordered rows).
- `.claude/CLAUDE.md`:
  - **SQL Analysis:** the lexer is the one place that splits SQL outside the parser
    (decision 5);
  - **Audit Log:** a file run is one `sql.file` event, not one per statement (decision 6);
  - the backend and frontend gating tables (`RunSqlFile` per statement, `DumpToFile` `read`
    + `export`, Dump SQL File…);
  - the QueryService list and the Settings RPCs;
  - the Desktop App section: editor files, Run SQL File, dumps, finding `pg_dump`, the
    Windows bundle and the `.deb`'s Recommends;
  - Key Files.
- `docs/features/audit-log.mdx`: `sql.file` and `data.dump` in the action table and as
  examples.
- `docs/features/sql-editor.mdx`: a short "SQL files (desktop app)" section.
- `CAPABILITY-MAP.md`: status.
- Push; dry runs until green on both systems.

**Acceptance criteria:**
- [x] Smoke passes locally (scratch PG16, `xvfb-run`) and in CI on both systems
- [x] The 9 spec success criteria are checked, with evidence (listed here when done)

**Verification:** the local smoke run; a green dry run of `release.yml` on both systems (job
logs through `gh run view --log`); the full vitest suite; `pnpm build`; `pnpm test:api`;
`npx tsc -b`; lint on the touched files

**Dependencies:** Tasks 1–17

**Files:** `tests/desktop-smoke/smoke.mjs`, `tests/desktop-smoke/seed.sql`, `.claude/CLAUDE.md`,
`docs/features/audit-log.mdx`, `docs/features/sql-editor.mdx`, `CAPABILITY-MAP.md`

**Scope:** M

**Done (e6e9b89, c2e54b4):**
- **Smoke:** 30/30 locally (scratch PG 19, `pg_dump` 19). Dry run 51315808355: Linux 31/31
  (`pg_dump` 16, server 16, "Ran 31 statements on pgc_restore", md5 equal) and Windows 30/30
  (bundled `pg_dump` 19, server 17, "Ran 28 statements", md5 equal). The update test passes
  7/7 on both.
- **CI flake fixed:** the stand-in `pg_dump` now writes its file before its first progress
  line (c2e54b4).
- **Success criteria 1–9:** 1–2 by Tasks 11, 13, 14 and the smoke; 3 by Tasks 3, 5 and 15; 4
  by Task 4 (74/74); 5–6 by Tasks 6, 7, 16 and 17; 7 by Task 9 and the Windows smoke; 8 by Task 4
  (1 GB); 9 by vitest, the build, `test:api`, `tsc` and lint at each merge.
- **Open, then fixed in Task 19:** `pg_dump` 17+ writes `SET transaction_timeout = 0` even for
  an older server, so its dump of a 16 server failed when run back there in one transaction.
  Task 19 skips that `SET` and says so (decision 9, the user's call).

---

## Task 19: Skip a SET of a setting the server doesn't have

**Description:** the packaged app's Run SQL File of a `pg_dump` 19 dump of a 16 server, back on
that server in one transaction, stopped with "Line 15: unrecognized configuration parameter
"transaction_timeout"" and changed nothing. Spec decision 9: `run.ts` skips a `SET` of a
setting the server doesn't have (asked with `SHOW`, under a savepoint in a transaction) and
lists it in `RunSqlFileResponse.skipped`; the end notice names it. The `sql.file` audit event
is unchanged.

**Files:** `server/lib/sql-file/run.ts`, `proto/query.proto`,
`server/services/query-service.ts`, `src/hooks/useQuery.ts`,
`src/components/sql-editor/RunSqlFileDialog.tsx`, `tests/sql-files-run.test.ts`,
`tests/sql-files-rpc.test.ts`, `tests/sql-files-roundtrip.test.ts`

**Done (81b177a, dd544ec, 5fccf00):**
- **Red first:** the new scratch-cluster case failed in both modes with "Line 13:
  unrecognized configuration parameter "transaction_timeout"" (line 13: the test dumps
  without `--verbose`, whose "Started on" lines make it 15 in the app's dumps).
- **PGlite:** made-up names are skipped and reported in both modes (mixed case, `LOCAL`,
  `TO DEFAULT`); a dotted and a known setting run; a `SET TRANSACTION ISOLATION LEVEL` after
  the check still works, in one transaction and in the file's own `BEGIN`. The RPC's last
  message carries `skipped`.
- **Scratch cluster 16, `pg_dump` 19** (`PGCONSOLE_PG_DUMP_TEST=1`): the dump runs back in
  both modes with `transaction_timeout` skipped, and the same schema and rows. A setting the
  role can't read (`session_preload_libraries`, after `GRANT SET`) runs; without the
  savepoint that run failed with "current transaction is aborted".
- **Checks:** full vitest 1,461 passed, 50 skipped; the gated suites 63 (`sql-files-dump`'s
  "streams the objects pg_dump works on" failed once, then passed 41/41 three times: a
  timing flake in the dump's progress, untouched here); `tsc -b`, `pnpm build`,
  `pnpm test:api`; lint on the touched files: no findings, before or after.
- **Not checked in the app:** a run needs the desktop app's file token, and Electron doesn't
  start from a worktree here; the notice's text was checked on sample results.

---

## Checkpoint H: Complete
- [ ] All Checkpoint H items in `plan.md` (the human review is yours)
