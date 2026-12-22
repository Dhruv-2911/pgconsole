# Tasks: data-export

Plan: [data-export-plan.md](data-export-plan.md). Spec: [SPEC-data-export.md](../../SPEC-data-export.md).
Status: **Approved 2026-12-22.**

---

## Task 1: Streaming writers (CSV, TSV, JSON, Markdown, SQL `INSERT`)

**Description:** `src/lib/export/`, with no Node or DOM imports:
- `types.ts`:
  - the column categories (`integer`, `float`, `numeric`, `boolean`, `json`, `text`);
  - `ExportColumn { name, category }`;
  - the writer interface: `begin()`, `row(values)` and `end()` each return `Uint8Array`
    chunks;
  - `categoryForOid(oid)` (built-in types; anything else is `text`) and
    `categoryForTypeName(name)` for the grid's type names.
- `formats.ts`: `createWriter(format, columns, { schema?, table? })` for `csv`, `tsv`,
  `json`, `markdown` and `sql`, following the spec's table:
  - typed columns use the type rules;
  - the CSV/TSV formula guard applies to `text` columns only;
  - JSON renames repeated column names;
  - SQL quotes identifiers and literals, and writes one statement per row.
- `src/lib/export-csv.ts` keeps its API (`EXPORT_FORMATS`, `serializeExport`,
  `exportRows`, `downloadText`, `exportToCsv`). Its serializers use the writers with every
  column as `text`, so the grid's output doesn't change.

**Acceptance criteria:**
- [x] `tests/export.test.ts` passes unchanged. The grid's CSV, TSV, JSON and Markdown are
      byte-identical to today's, including an empty result. Today's output for an empty result and for empty, null and quoted values was captured before the change, and new tests pin it. One deliberate difference: a result with a repeated column name now gives `id` and `id_2` in JSON, where the grid's object used to keep one `id`.
- [x] New tests cover each format with:
  - NULL, empty text, quotes, newlines, `|` and Unicode;
  - text starting with `=` in a text column, and `-5` in an integer column (no guard);
  - a 30-digit `numeric`, NaN in a float column, `bytea` (`\x00ff`), `json` (nested in
    JSON), arrays, `timestamptz`, booleans;
  - repeated column names.
- [x] The SQL writer's output for a table of those values, run into PGlite (the same table
      created empty), inserts rows whose text equals the source rows' (numeric, NaN, ±Infinity, `-1.5e-07`, text with `'` and a newline, `bytea`, `jsonb` with `'`, arrays, `timestamptz`, booleans, NULLs)
- [x] A writer keeps no rows: `row()` returns that row's bytes only. Checks: vitest 873 across 40 files; `tsc -b` and lint on the touched files pass

**Verification:**
- `pnpm vitest run tests/export.test.ts tests/export-formats.test.ts`
- `npx tsc -b`, lint on the touched files

**Dependencies:** none

**Files:** `src/lib/export/types.ts`, `src/lib/export/formats.ts`, `src/lib/export-csv.ts`,
`tests/export-formats.test.ts`

**Scope:** M

---

## Task 2: Excel writer, and Excel in the grid

**Description:** `pnpm add fflate` (approved, decision 7). Then:
- `src/lib/export/xlsx.ts`: the `xlsx` writer.
  - **Package:** `fflate`'s streaming `Zip` with `ZipDeflate`, holding
    `[Content_Types].xml`, `_rels/.rels`, `xl/workbook.xml`,
    `xl/_rels/workbook.xml.rels` and `xl/worksheets/sheet1.xml`. The sheet is written
    row by row with inline strings.
  - **Cells:** number cells for `integer`, `float` and `numeric` values Excel keeps
    exact (finite, at most 15 significant digits), otherwise text. Booleans are `t="b"`.
    NULL is an empty cell.
  - **Text:** characters XML can't hold are removed; text over 32,767 characters is cut,
    and `end()` reports the count.
  - **Sheet name:** at most 31 characters, without `[]:*?/\`.
  - **Row limit:** past 1,048,575 data rows the writer throws `ExcelRowLimitError` with
    the spec's message. The limit is a parameter, so tests can lower it.
- **The grid:** `EXPORT_FORMATS` gains Excel, so the grid's Export menu lists it.
  `exportRows` builds a Blob from the writer's chunks, and the grid's type names give the
  number cells. `AuditLog.tsx` uses only `exportToCsv`, so it doesn't change.

**Acceptance criteria:**
- [x] For a two-row table, unzipping (with `fflate`) gives the five parts, and each one's
      XML equals the expected text
- [x] Numbers, long numbers (text), booleans, NULL, text with `<&"` and control characters,
      over-long text (cut and counted) and sheet names follow the rules (also: `_xHHHH_` kept as typed, an emoji never split at the cut, columns past Z, the name History)
- [x] With the limit lowered to 3, the fourth data row throws `ExcelRowLimitError`
- [x] The grid's Export menu has Excel, and in the dev app it downloads
      `export-<timestamp>.xlsx` holding the result's rows. Checked in the packaged app instead of the dev app, as a new smoke check (moved here from Task 7): "the results grid's Export menu writes the rows to Excel" passes, and the smoke test passes 20 of 20 against a local PGlite stand-in (`pglite-smoke-db.mjs` in the scratchpad). Python's `zipfile` and XML parser accept every part, and `openpyxl` opens the file and reads `query` with the three rows. `QueryResults.tsx` needed no change: its menu lists `EXPORT_FORMATS`. Checks: vitest 884; `pnpm build`, `tsc -b` and lint pass

**Verification:**
- `pnpm vitest run tests/export-xlsx.test.ts tests/export.test.ts`
- `pnpm build`, `npx tsc -b`, lint on the touched files
- The dev app (`pnpm dev`, settings mode): run a query, Export → Excel

**Dependencies:** Task 1

**Files:** `package.json`, `pnpm-lock.yaml`, `src/lib/export/xlsx.ts`,
`src/lib/export-csv.ts`, `src/components/sql-editor/QueryResults.tsx`,
`tests/export-xlsx.test.ts`

**Scope:** M

---

## Checkpoint A: Formats
- [x] All Checkpoint A items in `plan.md`

---

## Task 3: The export engine and the `ExportToFile` RPC

**Description:**
- `server/lib/export-file.ts`:
  - **The registry:** a token registry (`add(token, path)`; `take(token)` works once,
    within 10 minutes), set by the server when it is the desktop backend.
  - **The export:** `exportToFile({ details, source, format, path, signal, onProgress })`
    opens its own client and runs in `sql.begin('read only', …)`. A query source first
    sets the `search_path` the way `ExecuteSQL` does. It reads `.raw().cursor(1000)`,
    maps the result's type OIDs to categories, writes the chunks to `<path>.part` with
    backpressure, and renames on completion.
  - **Failures:** on abort or error it deletes the `.part`, ends the client and rethrows.
  - **Progress:** reported at most twice a second.
- **Table source:** the table must exist as a table (`pg_class.relkind` `r` or `p`); then
  `SELECT * FROM "schema"."table"` with quoted identifiers.
- **Query source:** `parseSql` must give exactly one statement of kind `select`; the
  `sql` format is refused for queries.
- `proto/query.proto`: `rpc ExportToFile(ExportToFileRequest) returns (stream
  ExportToFileResponse)`. The source is a `oneof`, table or query; the response is
  progress (rows) or done (rows, file name, cells cut).
- `query-service.ts`, in order:
  1. Refuse when there is no registry (FailedPrecondition: "Exporting to a file is only
     available in the desktop app").
  2. Check permissions: a table needs `read` and `export`; a query needs
     `detectRequiredPermissions` and `export`.
  3. Take the token; an unknown or used one is refused.
  4. Run with `context.signal`, yielding progress.
  5. `auditExport` on completion, failure and cancel, with the rows written.
- `tests/export-file.scale.test.ts`: 1,000,000 rows to CSV and to Excel, measuring the
  process's RSS. It runs only with `PGCONSOLE_SCALE_TEST=1`.

**Acceptance criteria (against PGlite, through the RPC):**
- [x] A 10,000-row table exports in all six formats. The CSV's values equal the text
      Postgres gives for each value; the file appears only on completion, and no `.part`
      is left. (The SQL round trip uses a 200-row slice of the same all-types table:
      PGlite crashed running 10,000 `INSERT`s as one script.)
- [x] A query with a `WHERE` and a join exports exactly its rows: real NULLs in JSON,
      repeated names renamed, and the `search_path` used
- [x] `INSERT`, `UPDATE`, two statements, and the `sql` format for a query are refused
      before anything runs (and SQL that doesn't parse); the token stays usable
- [x] A `DELETE` in a `WITH`, `nextval()` and `SELECT … INTO` fail in the read-only
      transaction: the table and the sequence are unchanged, and there is no file. The
      parser already refuses the `WITH` (not kind `select`); an engine-level test shows
      the read-only transaction stops it too ("cannot execute SELECT in a read-only
      transaction")
- [x] Cancel (an aborted call) leaves no `.part`, and a file already at the path is
      untouched
- [x] An unknown, used or expired token is refused, and nothing is written; with no
      registry the RPC is refused
- [x] With the Excel limit lowered, the export stops with the message and leaves no file
- [x] Each export (completed, failed, cancelled) leaves one `data.export` audit event with
      its row count and format
- [x] Scale (local): 1,000,000 rows to CSV and to Excel, with RSS growth under 200 MB.
      CSV: 73.2 MB in 9.3 s, RSS 97 → 183 MB (growth 87 MB, first export's warm-up
      included); Excel: 34.1 MB in 19.0 s, growth 4 MB. PGlite ran in a child process.

Evidence: `tests/export-file.test.ts` 27/27 against PGlite through the handler; two
mutations (`read write` instead of `read only`; no `.part` cleanup) fail 5 and 6 of them.
`pnpm test --run` 911 passed (2 skipped: the scale test), `pnpm build`, `pnpm test:api`
(3/3), `tsc -b`, the strict check and lint on the touched files pass (`pnpm lint` still
reports 42 errors in files this module doesn't touch). Beyond the plan's files:
`scripts/build-server.mjs`'s banner imports `createRequire` under an alias, because
fflate's Node entry, now in the server bundle, imports `createRequire` too and the
duplicate stopped `dist/server.mjs` from loading (found by `pnpm test:api`).

**Verification:**
- `pnpm gen`, then `pnpm vitest run tests/export-file.test.ts`
- `PGCONSOLE_SCALE_TEST=1 pnpm vitest run tests/export-file.scale.test.ts`
- `pnpm test --run`, `pnpm build`, `pnpm test:api`, `npx tsc -b`, the strict check, lint

**Dependencies:** Tasks 1, 2

**Files:** `proto/query.proto`, `server/lib/export-file.ts`,
`server/services/query-service.ts`, `tests/export-file.test.ts`,
`tests/export-file.scale.test.ts`

**Scope:** L (the module's core; the parts are one unit)

---

## Task 4: The desktop bridge

**Description:**
- `desktop/export-file.ts` (main process):
  - `ipcMain.handle('export:choose')` checks that the sender is the `app://pgconsole`
    page, then shows the Save dialog on the main window, starting in Downloads with the
    default name and filtered to the format's extension.
  - It makes a token (32 random bytes, base64url), sends
    `{ type: 'export-file', token, path }` to the current backend over its message port,
    keeps token → path, and returns `{ token, fileName }`, or `null` when the dialog is
    cancelled.
  - `ipcMain.handle('export:show')` calls `shell.showItemInFolder` for a known token's
    path.
- `desktop/preload.ts` and `src/lib/desktop.ts`: `chooseExportFile({ defaultName,
  format })` and `showInFolder(token)`.
- `server/lib/settings/desktop.ts`: `parseExportFile(message)` is strict: the type, a
  token of at least 32 characters, an absolute path. `ParentPort` gains `on`.
- `server/index.ts` (desktop only): it creates the registry and adds each valid
  `export-file` message to it.

**Acceptance criteria:**
- [x] Unit: `parseExportFile` accepts a valid message, and refuses relative paths, short
      tokens, other types and missing fields
- [x] In the packaged app (`pnpm desktop:pack`, Xvfb, with `dialog.showSaveDialog`
      replaced in the main process):
  - `chooseExportFile()` returns a token and a file name, and `ExportToFile` with it
    writes the file;
  - the same token again is refused;
  - a call from the page with a made-up token is refused.
- [x] The preload exposes only the two new functions besides `onOpenSettings`, and no IPC
      event object reaches the page

Evidence: `tests/desktop-backend.test.ts` 29/29 (new: `parseExportFile` accepts a valid
message and refuses 7 bad ones; `acceptExportFiles` adds a valid file and acknowledges it,
and ignores an invalid one). Packaged app (`pnpm desktop:pack`, Xvfb, PGlite stand-in,
`/tmp/claude-1001/s/972782579924/scratchpad/bridge-check.mjs`) 12/12: the preload exposes
`chooseExportFile`, `onOpenSettings`, `showInFolder` only; the Save dialog opens on the
window in Downloads with the default name and a CSV filter; `ExportToFile` with the token
writes `customers.csv` (3 rows, no `.part`); the same token again and a made-up token get
`not_found`; a cancelled dialog gives `null`; an unknown format is refused; Show in Folder
shows the chosen file and nothing for an unknown token. Smoke 20/20 on the same package.
`pnpm test --run` 921 passed, `pnpm test:api` 3/3, `tsc -b`, the strict check and lint on
the touched files pass.
Beyond the plan: the main process waits for the backend's `export-file-added` answer
before giving the page its token, so `ExportToFile` (HTTP) can never arrive before the
token (message port); the channel names are in `desktop/export-channels.ts`, which imports
nothing, because the sandboxed preload can only require `electron`.

**Verification:**
- `pnpm vitest run tests/desktop-backend.test.ts`, `npx tsc -b`, lint
- The packaged-app check above (a short script in the scratchpad; Task 7 turns it into
  smoke checks)

**Dependencies:** Task 3

**Files:** `desktop/export-file.ts`, `desktop/main.ts`, `desktop/preload.ts`,
`src/lib/desktop.ts`, `server/lib/settings/desktop.ts`, `server/index.ts`,
`tests/desktop-backend.test.ts`

**Scope:** M (seven files, each change small)

---

## Checkpoint B: Engine
- [x] All Checkpoint B items in `plan.md`

---

## Task 5: Table export UI

**Description:**
- `src/lib/export/files.ts` (tested), pure helpers:
  - `defaultFileName(source, format, date)`;
  - `formatsFor(source)`: no `sql` for queries;
  - `exceedsExcelLimit(estimate)`.
- `src/hooks/useQuery.ts`: `exportToFile()` runs the streaming RPC with an
  `AbortController` and reports progress, completion or the error.
- `ExportFileDialog.tsx`:
  - the table's name and the formats as a radio list;
  - with Excel chosen and the `useTableInfo` estimate over the limit, the spec's warning;
  - **Export** calls `chooseExportFile()`; a cancelled Save dialog changes nothing.
- **Notices:** one `toastManager` toast updated in place: "Exporting public.orders:
  N rows" with **Cancel**. It then becomes "Exported N rows to <file>" with **Show in
  Folder**, or the error, with the cut-cell count when there is one.
- `ObjectTree.tsx` and `ObjectSidebar.tsx`: **Export…** in a table's context menu. Per
  the callback pattern, the sidebar passes `onExport` only in the desktop app and with
  `hasExport`.

**Acceptance criteria:**
- [x] Unit tests for the helpers
- [x] In the packaged app: right-click a table → Export… → CSV → (stubbed Save dialog) →
      the progress notice, then "Exported N rows to <file>" with Show in Folder; the file
      holds the whole table
- [x] Cancel during a large export (100,000 rows) stops it, says so, and leaves no file
- [x] Views, materialized views, functions and procedures have no Export…; nor does the
      browser version

Evidence: `tests/export-files.test.ts` 7/7 (file names, unsafe characters, formats per
source, the Excel limit and its warning). Packaged app (Xvfb, PGlite stand-in,
`/tmp/claude-1001/s/972782579924/scratchpad/ui-export-check.mjs`) 14/14: a table's menu has
Export…, a view, materialized view, function and procedure don't; the dialog lists six
formats; CSV of `customers` → "Exported 3 rows to public_customers_2026-12-22.csv" with
Show in Folder (shows that file), and the file has all 3 rows; `export_big` (300,000
rows) shows "Exporting public.export_big: 108,000 rows", Cancel → "Export of
public.export_big cancelled", no file and no `.part`; a window without the preload (the
browser version's page) has no Export…. Screenshots in
`/tmp/claude-1001/s/972782579924/scratchpad/ui-out/` (1-dialog, 2-progress, 3-done,
4-cancelled). Aborting the stream in the page reaches the backend through `app://` (the
cancel probe: the `.part` goes, and the audit has the rows written). Found here and
fixed separately: cancel dropped the connection without a rollback, which left PGlite's
shared session inside the read-only transaction; it now stops at the next batch and
rolls back (regression check in `tests/export-file.test.ts`; four cancels in a row, then
a write, on the stand-in). `pnpm test --run` 928 passed, `tsc -b`, `pnpm test:api`, lint
and the strict check pass.

**Verification:**
- `pnpm vitest run tests/export-files.test.ts`, `pnpm build`, `npx tsc -b`, lint
- The packaged app under Xvfb, with screenshots of the dialog and both notices

**Dependencies:** Tasks 3, 4

**Files:** `src/lib/export/files.ts`, `src/hooks/useQuery.ts`,
`src/components/sql-editor/ExportFileDialog.tsx`,
`src/components/sql-editor/ObjectTree.tsx`, `src/components/sql-editor/ObjectSidebar.tsx`,
`tests/export-files.test.ts`

**Scope:** M

---

## Task 6: Query export UI

**Description:**
- **The search path:** a result keeps the `search_path` it ran with, next to its SQL
  (`useEditorTabs.ts`), and the places that run queries pass it.
- `QueryResults.tsx`: **Export Query to File…** under the formats in the Export menu.
  It appears in the desktop app with `hasExport`, when the result's SQL parses
  (`parseSql`) as one `select`.
- It opens `ExportFileDialog` with a query source: no SQL `INSERT`, no estimate, and
  "Query results" as the title.

**Acceptance criteria:**
- [x] In the packaged app, a filtered query
      (`SELECT * FROM orders WHERE total > 50`) → Export Query to File… → JSON writes
      exactly those rows, with numbers as numbers and real NULLs
- [x] A result from an `INSERT … RETURNING`, or from two statements, doesn't offer it
- [x] With another schema selected, the query export uses the `search_path` the result
      ran with

Evidence: packaged app (Xvfb, PGlite stand-in,
`/tmp/claude-1001/s/972782579924/scratchpad/ui-query-check.mjs`) 9/9. The seed's `orders`
has no NULLs, so the filtered query joins `customers` and adds `NULLIF(country, 'US')`:
`… WHERE o.total > 50` → Export Query to File… → JSON gives exactly
`[{"id":1,"total":120.5,"name":"Asha","not_us":"IN"},{"id":3,"total":99.99,"name":"Ben","not_us":null}]`,
with `"total": 120.50` as written by Postgres (the grid shows that NULL as "(empty)"). The
dialog offers five formats, no SQL `INSERT`. An `INSERT … RETURNING` result and a
two-statement result offer only the grid's formats. With schema `other` selected,
`SELECT label FROM things` exports `other.things`' rows. Screenshots in
`/tmp/claude-1001/s/972782579924/scratchpad/query-out/`. `tsc -b`, vitest 928, and lint
(no new messages in the touched files; they had 81 before) pass.
Found here: Base UI renders each radio as a `<span role="radio">`, which a wrapping
`<label>` doesn't name, so the format radios had no accessible names; each now has an
`aria-label` (checked: names CSV…Excel, and clicking a label's text still picks it). The
Chat panel's schema radios have the same gap; left as they are.

**Verification:**
- `pnpm build`, `npx tsc -b`, lint
- The packaged app under Xvfb

**Dependencies:** Task 5

**Files:** `src/components/sql-editor/hooks/useEditorTabs.ts`,
`src/components/sql-editor/SQLEditorLayout.tsx`, `src/components/sql-editor/EditorArea.tsx`,
`src/components/sql-editor/QueryResults.tsx`,
`src/components/sql-editor/ExportFileDialog.tsx`

**Scope:** M

---

## Task 7: Smoke checks, LibreOffice in CI, dry runs

**Description:**
- `tests/desktop-smoke/seed.sql`: a small `export_check` table with the tricky values
  (NULL, quotes, a newline, Unicode, a 30-digit `numeric`, `bytea`, `jsonb`, an array).
- `smoke.mjs`: `dialog.showSaveDialog` and `shell.showItemInFolder` are replaced in the
  main process, recording the calls. New checks:
  1. `export_check` → Export… → CSV equals the expected file, and the notice says 3 rows
     with Show in Folder (clicked: the recorded path is the file).
  2. The same table → Excel: the file is a zip whose sheet holds the values.
  3. The grid's Export → Excel downloads an `.xlsx` (the `will-download` pattern).
  4. Export Query to File… on a filtered query → JSON with the expected rows.
- `release.yml`, Linux job:
  - install `libreoffice-calc-nogui`;
  - `soffice --headless --convert-to csv` the smoke test's `.xlsx`;
  - check the header and row count against the CSV export;
  - upload the exports with the smoke artifacts.
- Push, and run dry runs until both jobs are green.

**Acceptance criteria:**
- [x] The smoke test passes locally (Linux, Xvfb) with the new checks
- [x] A dry run is green on both systems, with the LibreOffice conversion in the Linux job

Evidence: locally 23/23 on the PGlite stand-in. The first dry run (50987760284) failed
twice, and both are fixed: LibreOffice 24.x refused the `.xlsx` ("source file could not
be loaded") because fflate sets the data-descriptor flag in local headers only (1d478c0:
the writer sets it in the central directory too; a test compares the two headers); and
Windows interrupted the grid's Excel download, saved to a relative path (c5b54a7). Run
50989093771 is green: smoke 23/23 and the update test 7/7 on Windows and Linux;
LibreOffice converted `public_export_check_2026-12-22.xlsx` to CSV and read 3 rows under
the same header. In the artifact, its CSV has every value as written (the 30-digit
`numeric` as text, `-0.5` as a number, the newline, the Unicode, `=Grüße 👋` as text).

**Verification:** the local smoke run; the Actions run (job logs through `gh api`)

**Dependencies:** Tasks 5, 6

**Files:** `tests/desktop-smoke/seed.sql`, `tests/desktop-smoke/smoke.mjs`,
`.github/workflows/release.yml`

**Scope:** M

---

## Checkpoint C: Complete
- [x] All Checkpoint C items in `plan.md` (human review: approved 2026-12-22)

### The spec's success criteria
1. **Whole tables, every format:** met. `tests/export-file.test.ts` exports a 10,000-row
   table in all six formats through the RPC, and the packaged app exports whole tables
   (smoke: `export_check` to CSV and Excel). The CSV's values equal Postgres's text for
   each value apart from the formula guard. At the review, CSV and TSV wrote NULL and
   empty text alike; you chose `COPY`'s way (decision 8): empty text is now `""` and NULL
   an empty field, and a test checks our CSV against PGlite's own `COPY … TO STDOUT WITH
   (FORMAT csv, HEADER)` for NULL, empty text, a comma, quotes and padded text (same
   fields; COPY ends lines with `\n` and leaves padded text unquoted).
2. **SQL round trip:** met. The SQL file of a 200-row slice of the all-types table, run
   into an empty copy, gives back the same rows (`::text` of every row compared).
3. **Scale:** met. 1,000,000 rows: CSV with RSS growth 87 MB (first export's warm-up
   included), Excel 4 MB.
4. **Progress and cancel:** met. Progress shows rows ("Exporting public.export_big:
   108,000 rows"); Cancel stops at the next 1,000-row batch and rolls back (the vitest
   cancel completes within the first progress interval; a query still on its first
   batch has its connection ended after a second). No file after cancel or failure, and
   an existing file is untouched until completion (vitest, packaged app).
5. **Excel:** met. The dialog's warning shows for an estimate over the limit (packaged
   app, estimate set to 2,000,000 in the stand-in); a lowered limit stops with the
   message and leaves no file (vitest); LibreOffice opens the file in the Linux CI job.
6. **Grid:** met. The grid's Export menu has Excel (smoke, both systems); the existing
   four formats are unchanged (`tests/export.test.ts` unchanged). Export Query to File…
   writes a filtered query's rows with real NULLs (smoke JSON; CSV with another schema's
   `search_path`; the query path uses the same writers as the six-format table tests).
   `INSERT`, `UPDATE`, two statements, a data-modifying `WITH` and unparseable SQL are
   refused before running; `nextval()` and `SELECT … INTO` fail in the read-only
   transaction and change nothing.
7. **Safety:** met. The backend writes only paths the main process received from the
   Save dialog, by one-time token (unknown, used and expired tokens refused: vitest and
   the packaged app); without the desktop registry the RPC is refused.
8. **No regressions:** met. vitest 931, `pnpm build`, `pnpm test:api`, `tsc -b`, the
   strict check, touched-file lint (`pnpm lint`'s 42 errors are all in files this module
   doesn't touch), and smoke on both systems; the release workflow is green.
