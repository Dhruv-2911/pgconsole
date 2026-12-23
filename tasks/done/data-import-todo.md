# Tasks: data-import

Plan: [data-import-plan.md](data-import-plan.md). Spec: [SPEC-data-import.md](../../SPEC-data-import.md).
Status: **Approved 2026-12-22.**

---

## Task 1: CSV/TSV reader

**Description:** `server/lib/import/`:
- `types.ts`: the reader options (`format`, `header`, `delimiter`, `sheet`); a row
  (`{ row, values }`); `ImportFileError` with the row number (and column, when
  known).
- `csv.ts`: a streaming RFC 4180 parser over a byte stream:
  - UTF-8 decoded with `TextDecoder('utf-8', { fatal: true })` as chunks arrive; a BOM is
    skipped; invalid UTF-8 stops with "This file isn't UTF-8 text. In Excel, save it as
    CSV UTF-8.";
  - `"…"` quoting with `""` inside, line breaks inside quotes kept, CRLF/LF/CR between
    records; an empty field is NULL, `""` is empty text;
  - each record carries the line it starts on;
  - the delimiter detected from the first lines (`,` `;` tab `|`, counted outside
    quotes, the most consistent wins; `,` on a tie), or given;
  - a record with more or fewer fields than the first one stops with its line number;
  - the formula guard removed (decision 8), in values and header names: a leading `'`
    followed by optional spaces and `=`, `+`, `-`, `@`, tab or CR is dropped.

**Acceptance criteria:**
- [x] Tests cover quotes, `""` inside quotes, empty fields and `""`, line breaks in
      quotes, CRLF/LF/CR, a BOM, invalid UTF-8 (refused with the message), delimiter
      detection for each candidate, a given delimiter, ragged records (refused with the
      line), and the guard (removed only when what follows would be guarded) (37 tests in tests/import-csv.test.ts)
- [x] Input fed one byte at a time parses the same as whole (chunk boundaries inside
      quotes, CRLF and multi-byte characters)
- [x] The CSV and TSV that `createWriter` makes with the file-export options
      (`quoteEmptyText`) for a set of tricky values (NULL, empty text, quotes, newlines,
      `=`/`+`/`-` text, Unicode, a 30-digit `numeric`) read back to the same values (12 rows of tricky values, header `=label` included; tsc -b, the strict check and lint on the touched files pass)

**Verification:** `pnpm vitest run tests/import-csv.test.ts`; `npx tsc -b`; lint on the
touched files

**Dependencies:** none

**Files:** `server/lib/import/types.ts`, `server/lib/import/csv.ts`, `tests/import-csv.test.ts`

**Scope:** M

---

## Task 2: Excel reader

**Description:** `pnpm add saxes` (approved, decision 4). Then:
- `server/lib/import/zip.ts`: open a file, find the end-of-central-directory record
  (zip64 when present), list the parts from the central directory, and stream any part
  inflated from its local header (stored or deflated, with or without a data
  descriptor), using `fflate`'s streaming `Inflate`.
- `server/lib/import/xlsx.ts`:
  - `xl/workbook.xml` (sheet names, `date1904`) and its relationships (each sheet's part);
  - `xl/styles.xml`: which cell styles are dates (built-in formats 14–22 and 45–47, and
    custom codes with d/m/y/h/s outside quotes and brackets);
  - `xl/sharedStrings.xml` into memory (plain and rich-text runs);
  - the chosen sheet (first by default) streamed through `saxes`: `s`, `inlineStr`, `str`,
    `b`, `e` and number cells; dates as `yyyy-mm-dd` or `yyyy-mm-dd hh:mm:ss` from the
    1900 or 1904 system; missing cells NULL; rows with no values skipped; a cell beyond
    the header's last column, or an error cell, stops with the row and column;
  - (no `kinds`: dates, booleans and numbers already read as text the guesser recognises;
    removed in Task 3).

**Acceptance criteria:**
- [x] Files from our own Excel writer read back to the values written (text, numbers kept
      exact, booleans as `true`/`false`, NULL as empty cells)
- [x] Workbooks built in the tests the way Excel and LibreOffice write them: shared
      strings (plain and rich text), formula results (`t="str"` and numbers), booleans,
      error cells (refused with "Row 7, column C holds an Excel error (#N/A)"), dates with
      built-in and custom formats, the 1904 system, missing cells, blank rows, a second
      sheet chosen by name, and the parts stored after the sheet in the zip
- [x] A file that isn't a zip, or a zip without a workbook, is refused: "This file isn't an
      Excel workbook (.xlsx)"
- [x] `saxes` and `xmlchars` are the only new packages in `pnpm-lock.yaml`

**Verification:** `pnpm vitest run tests/import-xlsx.test.ts`; `npx tsc -b`; lint on the
touched files

**Dependencies:** Task 1 (`types.ts`)

**Files:** `package.json`, `pnpm-lock.yaml`, `server/lib/import/zip.ts`,
`server/lib/import/xlsx.ts`, `tests/import-xlsx.test.ts`

**Scope:** M

---

## Task 3: JSON reader and type guessing

**Description:**
- `server/lib/import/json.ts`: refuse files over 200 MB (now 50 MB, see Checkpoint B) before reading; `JSON.parse` with
  a reviver that keeps each number's source text; the top level must be an array of
  objects; columns in order of first appearance; a missing key is NULL; `true`/`false`
  as text; nested objects and arrays as JSON text (numbers inside keep their digits too).
- `server/lib/import/guess.ts`: a type per column from the first 1,000 rows, in the
  spec's order (`boolean`, `bigint`, `numeric`, `date`, `timestamp`, `timestamptz`,
  `jsonb`, `text`); integers fit `numeric`, dates fit `timestamp`, both fit `timestamptz`;
  a number with a leading zero is text; a column with no values is `text`.

**Acceptance criteria:**
- [x] JSON: a 30-digit number and `-0.5` keep their digits; nested values come back as
      JSON text; missing keys are NULL; non-arrays, arrays of non-objects and files over
      the limit (lowered in the test) are refused with their messages
- [x] The JSON our export writer makes for the tricky values reads back to the same values
- [x] Guessing: each type, a column mixing integers and decimals (`numeric`), integers past
      `bigint`'s range (`numeric`), dates and timestamps with and without offsets, Excel
      dates, JSON objects (`jsonb`), empty columns (`text`), and leading zeros (`text`)

**Verification:** `pnpm vitest run tests/import-json.test.ts tests/import-guess.test.ts`;
`npx tsc -b`; lint on the touched files

**Dependencies:** Task 1 (`types.ts`)

**Files:** `server/lib/import/json.ts`, `server/lib/import/guess.ts`,
`tests/import-json.test.ts`, `tests/import-guess.test.ts`

**Scope:** S

---

## Checkpoint A: Readers
- [x] All Checkpoint A items in `plan.md`

---

## Task 4: The import engine

**Description:** `server/lib/import-file.ts`:
- `previewImport({ filePath, options })`: the columns with guessed types, the first 20
  rows, the sheet names (Excel) and the detected delimiter (CSV).
- `importFile({ details, filePath, options, target, mode, columns, signal, onProgress,
  batchLimits })`:
  - its own connection; one transaction;
  - an existing table's columns from the catalog (`format_type`, identity, generated,
    the primary key); the mapping checked against them (generated columns refused;
    Upsert needs every key column matched);
  - a new table: `CREATE TABLE` with the given names and types, inside the transaction;
  - Replace: `DELETE FROM` first;
  - batches of `INSERT INTO … ("a", …) [OVERRIDING SYSTEM VALUE] SELECT u.a::<type>, …
    FROM unnest($1::text[], …) AS u(a, …)` up to the row and byte limits, with
    `ON CONFLICT (<key>) DO UPDATE SET … = EXCLUDED.…` (or `DO NOTHING`) for Upsert;
  - a savepoint before each batch; on failure, the row and then the column found as the
    spec says, and everything rolled back;
  - `signal` checked between batches (rollback), with the 1-second fallback that closes
    the connection; `onProgress` at most twice a second.

**Acceptance criteria:**
- [x] Append, Replace and Upsert into existing tables give the rows the spec says
      (Upsert updates matched keys, adds the rest, and `DO NOTHING` when only keys match)
- [x] Unmatched columns get their defaults; a matched `GENERATED ALWAYS` identity column
      keeps the file's ids; a generated column can't be matched
- [x] A new table is created with the given names and types, and doesn't exist after a
      failed or cancelled import
- [x] **Round trip:** the all-types sample table (`exp_sample`, 200 rows), written by the
      export writers to CSV, TSV, JSON and Excel files, imports into empty copies with
      the same `::text` rows (Excel: empty text comes back NULL)
- [x] A bad value gives "Row N, column "c": <Postgres's message>" with the right row for
      each format, and the table is unchanged; an Upsert file with a key twice in one
      batch gives the batch's rows and Postgres's text
- [x] Cancel between batches rolls back, and the connection is usable afterwards
- [x] Batches respect both limits (checked with small limits)

**Verification:** `pnpm vitest run tests/import-file.test.ts`; `npx tsc -b`; lint on the
touched files

**Dependencies:** Tasks 1–3

**Files:** `server/lib/import-file.ts`, `tests/import-file.test.ts`

**Scope:** M

---

## Task 5: The RPCs, read tokens and the audit

**Description:**
- `proto/query.proto`: `PreviewImportFile` (unary) and `ImportFromFile` (server
  streaming) with their messages; `pnpm gen`.
- `server/lib/export-file.ts`: the registry gains `peek()` and a lifetime parameter;
  `set/getImportFileRegistry` for a second instance (30 minutes).
- `server/lib/audit.ts`: `auditImport` (`data.import`): table, mode, format, file name,
  row count, and completed / failed / cancelled.
- `server/services/query-service.ts`: both handlers, refused without the import
  registry; permissions `write` (+ `ddl` for a new table) through `requirePermissions`;
  the preview peeks the token, the import takes it; errors mapped as for
  `ExportToFile`; progress streamed; every import audited.

**Acceptance criteria:**
- [x] Through the RPCs: the preview returns columns, guessed types, rows (NULL apart from
      empty text), sheets and delimiter; the import streams progress and a final count
- [x] The preview doesn't use up the token and the import does; unknown, used and expired
      tokens are refused; an export token doesn't work for an import
- [x] Without the registry both RPCs are refused; an IAM denial (TOML config, as the
      export tests do) refuses before anything changes, and keeps the token
- [x] Completed, failed and cancelled imports are audited with their fields

**Verification:** `pnpm gen`; `pnpm vitest run tests/import-file.test.ts`; `pnpm build`;
`pnpm test:api`; `npx tsc -b`; lint on the touched files

**Dependencies:** Task 4

**Files:** `proto/query.proto`, `server/lib/export-file.ts`, `server/lib/audit.ts`,
`server/services/query-service.ts`, `tests/import-file.test.ts`

**Scope:** M

---

## Task 6: The desktop bridge

**Description:**
- `desktop/import-file.ts`: on `pgconsole:import-choose` from the app's own page, the
  Open dialog (filters: the four formats together, then each); a token sent to the
  backend as an `import-file` message, acknowledged as `import-file-added` before the
  page gets `{ token, fileName }`. The export's page check and backend hand-off are
  shared with it.
- `server/lib/settings/desktop.ts` and `server/index.ts`: the import registry, fed from
  `import-file` messages.
- `desktop/preload.ts`, `src/lib/desktop.ts`: `chooseImportFile()`.

**Acceptance criteria:**
- [x] Unit tests: `import-file` messages are parsed and acknowledged as the export's are,
      and go to the import registry only
- [x] In the packaged app (dialog replaced in the test): `chooseImportFile()` → the
      preview and the import work from the page's console; the token is refused after
      the import; a closed Open dialog gives `null` (bridge check 6/6 on release/linux-unpacked under xvfb-run against a scratch PG16: closed dialog null; token + name; preview twice (NULL apart from ''); import into a new table streams {rows: 3, done}; token then refused by import (not_found) and preview (404))

**Verification:** `pnpm vitest run tests/desktop-backend.test.ts`; `pnpm desktop:pack`
and a bridge check script under `xvfb-run`; `npx tsc -b`

**Dependencies:** Task 5

**Files:** `desktop/import-file.ts`, `desktop/export-file.ts`, `desktop/export-channels.ts`,
`desktop/main.ts`, `desktop/preload.ts`, `src/lib/desktop.ts`,
`server/lib/settings/desktop.ts`, `server/index.ts`, `tests/desktop-backend.test.ts`

**Scope:** M (small changes in many files)

---

## Checkpoint B: Engine
- [x] All Checkpoint B items in `plan.md`

---

## Task 7: Import into an existing table

**Description:**
- `ObjectTree.tsx`: **Import…** in a table's context menu, when the app is the desktop
  app and the user has `write` (an `onImport` prop, as `onExport`).
- `ImportFileDialog.tsx`:
  1. **File:** the file's name and **Choose File…**, the format, and the header,
     delimiter and sheet options; each change asks for a new preview.
  2. **Columns:** the first rows; each table column (`useColumns`) with its file column
     or *Default*, matched by name to start with; the mode, with Upsert disabled (and
     why) when the table has no primary key (`useConstraints`) or a key column has no
     match.
- `useQuery.ts`: `previewImportFile` and `importFromFile` (streaming, with a signal).
- The notices, as export's: progress with **Cancel**, completion, error that stays; the
  table's cached data and info refreshed after a completed import.

**Acceptance criteria:**
- [ ] The menu item shows only in the desktop app with `write`
- [x] A UI check in the packaged app (as for export): choose a CSV, see the preview and
      the matches, change one, import with each mode, see the counts; a bad value shows
      the row and column and the table is unchanged; Cancel works (UI check 7/7 in release/linux-unpacked against the scratch PG16: preview + name matching (case-insensitive) with the generated column left out; Append with a column set to Default; Replace; Upsert disabled until the key is matched, then updates and adds; a bad value names row 3, column id, table unchanged; Cancel on a 1M-row import, table unchanged)
- [x] Every control has an accessible name (the export dialog's radios needed one)

**Verification:** `pnpm build`; `npx tsc -b`; lint on the touched files; the UI check
script against the packaged app and the scratch Postgres cluster

**Dependencies:** Task 6

**Files:** `src/components/sql-editor/ObjectTree.tsx`,
`src/components/sql-editor/ObjectSidebar.tsx`,
`src/components/sql-editor/ImportFileDialog.tsx`, `src/hooks/useQuery.ts`

**Scope:** M

---

## Task 8: Import into a new table

**Description:**
- `ObjectTree.tsx`: a context menu on the **Tables** heading with **Import into New
  Table…**, in the desktop app with `write` and `ddl`.
- `ImportFileDialog.tsx`, new-table variant of step 2: the table name (the file's name
  without its extension), and each file column with a box to include it, its name and
  its type (the guess, editable as free text). Names must be non-empty, unique and at
  most 63 bytes.
- After a completed import, the object tree lists the new table.

**Acceptance criteria:**
- [x] The menu item shows only in the desktop app with `write` and `ddl` (canImportNewTable in ObjectSidebar.tsx: window.pgconsoleDesktop, hasWrite, hasDdl and a selected schema; the server also checks write + ddl for create_table)
- [x] A UI check in the packaged app: a CSV into a new table with the guessed types, one
      type changed and one column left out; the table appears in the tree with those
      columns; a failing import leaves no table (ui-check8.mjs 5/5 in release/linux-unpacked: proposed name and types bigint, numeric, date, text, text; empty and duplicate names refused; numeric(10,2) with column 5 left out created orders_2026, which the tree lists, with the columns id bigint, amount numeric(10,2), placed date, note text in the catalog (the tree lists tables, not their columns); a failing import left no table and said to choose text)

**Verification:** `pnpm build`; `npx tsc -b`; lint on the touched files; the UI check
script

**Dependencies:** Task 7

**Files:** `src/components/sql-editor/ObjectTree.tsx`,
`src/components/sql-editor/ObjectSidebar.tsx`,
`src/components/sql-editor/ImportFileDialog.tsx`

**Scope:** M

---

## Task 9: Smoke checks, LibreOffice's workbook in CI, docs; dry runs

**Description:**
- `tests/desktop-smoke/smoke.mjs`: with the Open dialog replaced, import the smoke
  table's CSV export into a new table, and back into a copy with Replace; compare the
  values with a query.
- `.github/workflows/release.yml` (Linux job): LibreOffice, installed before the smoke
  step, saves a CSV fixture as `.xlsx`; the smoke test imports both files and finds the
  same values.
- `.claude/CLAUDE.md`: the permission and gating tables, the QueryService list, the
  Desktop App section and Key Files.
- Push; dry runs until green on both systems.

**Acceptance criteria:**
- [x] Smoke passes locally (scratch Postgres cluster) and in CI on both systems (locally 26/26 three times against a scratch PG16, with an openpyxl workbook standing in for LibreOffice's; CI run 51057656443: Windows 25/25 (the LibreOffice check runs on Linux only), Linux 26/26; update 7/7 on both, check-deb PASS on all three images, vitest 1064 (Windows) and 1066 (Linux))
- [x] The Linux job imports LibreOffice's `.xlsx` with the CSV's values (run 51057656443: both files imported into new tables with the types bigint, text, numeric, date, timestamp, text, and the query in the app found 0 missing, 0 extra)
- [x] The 9 spec success criteria are checked, with evidence (listed under Success criteria above)

**Verification:** a green dry run of `release.yml` on both systems

**Success criteria, with evidence (2026-12-22):**
1. Four formats, both targets: the readers are the same for both targets. `importFile:
   round trip` imports CSV, TSV, JSON and Excel into an existing table; `previewImport`
   and `PreviewImportFile` read each format; `importFile into a new table` and
   `ImportFromFile creates a new table` create tables. Columns are matched by name and
   changeable in the dialog (Task 7 UI check); the smoke test imports CSV into both
   targets and LibreOffice's Excel workbook into a new table.
2. Round trip: `importFile: round trip` (200 rows exported to CSV, TSV, JSON and Excel,
   imported into an empty copy, the same rows; NULL and empty text apart); in the
   packaged app, the smoke table's CSV export imports into a new table and into a copy
   with the same rows (query in the app: 0 missing, 0 extra).
3. Modes: the Append, Replace and Upsert tests in `tests/import-file.test.ts`; Task 7 UI
   check; the smoke test's Replace leaves exactly the file's rows.
4. New tables: Task 8 UI check (guessed types shown and edited; a failing import leaves
   no table); `leaves no table behind when a value is refused` and `… when cancelled`.
5. All or nothing: `importFile: a value Postgres refuses` (row and column named, table
   unchanged); cancel tests; measured against the scratch PG16: a 1,000,000-row CSV
   import cancelled after 2 s and 5 s stopped 8 ms and 7 ms after Cancel, with 0 rows
   in the table.
6. Scale: Checkpoint B (1,000,000 rows: CSV 105 MB, Excel 129 MB).
7. Files from elsewhere: the Linux job's smoke check imports the `.xlsx` LibreOffice
   saved from `import-fixture.csv`, with the same types and values (see below).
8. Safety: tokens from the Open dialog only (`refuses unknown and expired tokens, and an
   export's token`; `the token works once`); `is refused outside the desktop app`;
   `records each completed, failed and cancelled import`; permissions checked before
   the token is used. The import code only opens the file read-only (`open(…, 'r')`,
   `readFile`, `createReadStream`, `stat`); nothing writes, renames or deletes it.
9. No regressions: vitest 1066 passed (5 skipped: the opt-in scale tests), `pnpm build`,
   `pnpm test:api`, `tsc -b`, the strict check and touched-file lint clean; smoke and
   release workflow below.

**Dependencies:** Tasks 7–8

**Files:** `tests/desktop-smoke/smoke.mjs`, `tests/desktop-smoke/` (a CSV fixture),
`.github/workflows/release.yml`, `.claude/CLAUDE.md`

**Scope:** M

---

## Checkpoint C: Complete
- [ ] All Checkpoint C items in `plan.md` (the human review is yours)
