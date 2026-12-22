# Spec: data-import

Module of [CAPABILITY-MAP.md](CAPABILITY-MAP.md). Builds on `data-export` (its file formats,
its Save-dialog bridge and its file-token registry). Status: **Approved 2026-12-22.**

## Objective

Load a CSV, TSV, Excel or JSON file into a table from the desktop app, the way Navicat's
Import Wizard and Beekeeper's **Import from File** do: into an existing table or a new
one, with the file's columns matched to the table's, and as one change that either
completes or leaves the database as it was. Today the only way to load a file is SQL
written by hand.

### User stories

1. I right-click a table in the object tree and choose **Import…**. I pick a file in the
   system Open dialog; the format comes from its extension.
2. I see the file's first rows and how its columns match the table's. Columns match by
   name, ignoring case; I can change any match or leave a table column to its default.
3. I choose how to load: **Append** adds the rows; **Replace** deletes the table's rows
   first; **Upsert** updates the rows whose primary key is in the file and adds the rest.
4. I right-click the **Tables** heading and choose **Import into New Table…**. pgconsole
   proposes a table name (the file's name), column names (the header) and types guessed
   from the data, and I can change any of them before importing.
5. While it runs, a notice shows how many rows are loaded, with **Cancel**. When it is
   done it says how many rows went into which table.
6. If a value doesn't fit (text in a number column, say), the import stops, nothing is
   changed (a new table isn't created), and the message names the row and the column.
   Cancel changes nothing either.
7. A file of any size imports: CSV and Excel are read as they stream, so memory stays
   flat. JSON is read whole, up to 50 MB.
8. A file Export wrote comes back as the same rows: NULL stays NULL and empty text stays
   empty text (CSV, TSV and JSON), and text Export guarded against spreadsheet formulas
   comes back without the guard.

## Scope

**In:**
- **Import…** in a table's context menu and **Import into New Table…** on the **Tables**
  heading, in the desktop app.
- An import dialog in steps (file and options, columns, import), the system Open dialog,
  a progress notice with Cancel, and a completion notice.
- Readers for CSV, TSV, Excel (`.xlsx`) and JSON (an array of objects).
- Three modes for existing tables: Append, Replace, Upsert.
- New tables, with types guessed from the data and editable.
- Two RPCs: a preview of the file, and the import itself, streaming progress.
- Unit and RPC tests, a scale test, and smoke-test checks in the packaged app.

**Out:**
- Formats other than the four: Markdown, SQL files (that is `sql-files`), JSON Lines,
  `.xls`, `.ods`.
- Encodings other than UTF-8, a NULL-text setting, whitespace trimming, skipping rows,
  a custom quote character (decision 5).
- Views, partitions as targets of their own (the partitioned table is the target),
  several files or tables at once.
- Keeping going past a bad row: an import is all or nothing.
- The browser version (`pgconsole.toml` servers): the server can't read the user's disk.

## Assumptions

1. **Where it runs:** the desktop app only. The backend there is a process on the user's
   own computer, so it reads the file itself, as Beekeeper's utility process does.
2. **Permissions:** an import needs `write`; one into a new table also needs `ddl`.
   Settings mode has no IAM, so the desktop app allows both; the checks stay for when it
   has.
3. **Audit:** every import is recorded with `auditImport` (`data.import`): the table, the
   mode, the format, the file's name, the row count, and whether it completed, failed or
   was cancelled.
4. **All or nothing:** one transaction. A new table is created inside it, so a failed or
   cancelled import leaves no table behind.
5. **NULL and empty text, as Export writes them** (data-export decision 8): in CSV and TSV
   an empty field is NULL and `""` is empty text; in Excel an empty cell is NULL (Excel
   can't hold empty text, so it comes back as NULL); in JSON `null` is NULL.
6. **Values go to Postgres as text** and Postgres converts them to the column's type, as
   `COPY` does: `1,5` is refused for a `numeric`, `2026-12-22` fits a `date`, `{a,b}` fits
   a `text[]`. Nothing is rounded on the way.
7. **Column matching:** by name, ignoring case and surrounding spaces. Table columns
   without a match get their default. Generated columns aren't offered.
8. **Upsert needs a primary key,** and every key column must be matched. Without one,
   Upsert isn't offered.
9. **A new table's name** defaults to the file's name without its extension; columns
   come from the header (`column_1`, … without one). It gets no primary key.

## Design

### Reading the file

| Format | Rules |
|---|---|
| CSV / TSV | RFC 4180, as Export writes it: fields quoted with `"`, `""` inside quotes for a quote, line breaks inside quotes kept; CRLF, LF or CR between rows. Our own small streaming parser: papaparse doesn't say whether a field was quoted, so it can't tell `""` from an empty field. The CSV delimiter is detected from the first lines (`,` `;` tab `\|`) and can be changed; TSV uses tab. A row with more or fewer fields than the header stops the import, as `COPY` does. The `'` Export puts before text starting with `=`, `+`, `-`, `@`, tab or CR (its formula guard) is removed, header names included (decision 8). |
| Excel (`.xlsx`) | The first sheet, or the one chosen. Shared strings, inline strings and formula results are text; numbers keep the digits the file stores; TRUE/FALSE become `true`/`false`; a number with a date format becomes `yyyy-mm-dd` or `yyyy-mm-dd hh:mm:ss`, in the 1900 or 1904 date system the workbook uses; an error cell (`#N/A`) stops the import. Empty and missing cells are NULL; rows with no values are skipped. |
| JSON | One array of objects, as Export writes it, read whole (up to 50 MB; a bigger file is refused with a hint to use CSV). Keys become columns in the order they first appear; a key an object lacks is NULL. Numbers keep all their digits (`JSON.parse` with the number's source text); `true`/`false` as they are; nested objects and arrays as JSON text; strings as they are. Anything else is refused. |

- **Encoding:** UTF-8, with or without a byte-order mark. A file that isn't UTF-8 is
  refused: "This file isn't UTF-8 text. In Excel, save it as CSV UTF-8."
- **Header row:** on by default for CSV, TSV and Excel; can be turned off.
- **Excel without loading the sheet into memory:** the zip's central directory gives each
  part's place in the file, so the parts are read in the order needed (workbook, styles,
  shared strings, then the sheet), each inflated by Node's `zlib` as it streams and parsed
  by `saxes`. Only the shared strings are held in memory, as UTF-8 in one buffer.
- **Row numbers in messages** are where the user finds the row: the sheet's row number
  in Excel, the line in a CSV or TSV (a quoted line break makes a record span lines; the
  record's first line is given), the object's position in JSON.

### Guessing types (new tables)

From the first 1,000 data rows, each column gets the first type in this list that every
non-empty value fits. The readers have already written Excel's and JSON's own types as
this text (dates as `yyyy-mm-dd`, booleans as `true`/`false`, nested JSON as JSON text):

`boolean` (`true`/`false`, `t`/`f`) → `bigint` (integers in its range) → `numeric` →
`date` (`yyyy-mm-dd`) → `timestamp` (`yyyy-mm-dd hh:mm[:ss[.f]]`, with a space or `T`) →
`timestamptz` (the same with `Z` or an offset) → `jsonb` (JSON objects and arrays) →
`text`. A type also takes what Postgres reads as it from the types before it: integers fit
`numeric`, dates fit `timestamp`, both fit `timestamptz`. A number with a leading zero
(`02134`) is text, so its zeros aren't lost. A column with no values is `text`.

The guesses are shown and can be changed to any type name (`varchar(20)`, `uuid`, …).
A later row that doesn't fit stops the import at that row, and the message suggests
choosing `text` for the column.

### Loading

- **Connection:** its own, as export's, so a long import doesn't hold up the editor.
- **Transaction:** `BEGIN`; for a new table `CREATE TABLE "schema"."name" (…)`; for
  Replace `DELETE FROM "schema"."table"` (not `TRUNCATE`, which needs its own privilege
  and refuses a table other tables' foreign keys point at); the batches; `COMMIT`. Every
  identifier is quoted; values are only ever parameters.
- **Batches:** up to 1,000 rows or 1 MB of values, one statement each:
  `INSERT INTO "s"."t" ("a", "b") SELECT u.a::<type of a>, u.b::<type of b> FROM
  unnest($1::text[], $2::text[]) AS u(a, b)`, with the column types read from the
  catalog (`format_type`). Upsert adds `ON CONFLICT ("key") DO UPDATE SET "a" =
  EXCLUDED."a"` (`DO NOTHING` when only key columns are matched). A matched identity
  column that is `GENERATED ALWAYS` gets `OVERRIDING SYSTEM VALUE`, so the file's ids are
  kept.
- **Finding a bad row:** each batch runs after a `SAVEPOINT`. When one fails, its rows
  are tried one by one to find the first that fails, and that row's values one by one to
  find the column. The message is then "Row 1,235, column "amount": invalid input syntax
  for type numeric: "12,5"", and the whole transaction is rolled back. (When no single row
  fails, as with an Upsert file that has one key twice in a batch, the message gives the
  batch's rows and Postgres's own text.)
- **Cancel:** aborting the call stops before the next batch and rolls back; if the
  database is in the middle of a statement, the connection is closed after a second,
  which rolls back too (as export does).

### The file and the desktop bridge

1. The dialog asks the main process for a file: `pgconsoleDesktop.chooseImportFile()`
   shows the native Open dialog, filtered to the four formats.
2. The main process gives the backend the chosen path over the message port under a
   token (as export's Save dialog does); the page gets the token and the file's name.
   The preview may read the file under the token any number of times; the import takes
   the token, so it works once. A token lasts 30 minutes.
3. The backend only reads that file. It never writes it, and reads no other path.

### RPCs (`proto/query.proto`, QueryService)

- `PreviewImportFile(connection_id, file_token, options)` → the columns (name and guessed
  type), the first 20 rows (with NULL kept apart from empty text), the sheet names for
  Excel, and the detected delimiter for CSV. `options` is the format, header on or off,
  the CSV delimiter and the sheet.
- `ImportFromFile(connection_id, file_token, options, target, mode, columns)` streams
  progress messages (rows loaded) about twice a second, and a final one with the row
  count. `target` is an existing table (`schema`, `table`) or a new one (`schema`, `name`,
  and each column's name and type); `columns` matches each table column to a file column
  or to none.
- **Errors:** the bad row and column as above, a permission error, "This file isn't
  UTF-8 text…", the JSON size limit, a file that isn't what its format says, Upsert
  without a matched primary key, or an unknown, used or expired token.
- **Where they work:** only when the server runs as the desktop backend (`--desktop`).

### UI

- **Object tree** (`ObjectTree.tsx`): **Import…** in a table's context menu (desktop app,
  `write`); **Import into New Table…** in a context menu on the **Tables** heading
  (desktop app, `write` and `ddl`).
- **Import dialog**, one dialog in steps:
  1. **File:** the chosen file's name with **Choose File…**, the format (from the
     extension, changeable), and the options that apply: header row, delimiter, sheet.
  2. **Columns:** the first rows as a small table. For an existing table, each table
     column with a list to pick its file column (or *Default*), and the mode. For a new
     table, its name, and each file column with a name, a type and a box to leave it out.
  3. **Import** closes the dialog and starts the import.
- **Progress notice:** "Importing into public.orders: 120,000 rows" with **Cancel**.
- **When it finishes:** "Imported 1,204,331 rows into public.orders" (and the object tree
  and an open view of the table refresh), or the error, which stays until dismissed. The
  next import dialog closes an error notice still showing and shows its message at the top
  (notices sit above dialogs, where it would cover the Import button).

## Tech Stack

- **One new dependency: `saxes` 6.0.0** (ISC, 164 KB unpacked, released 2021 and unchanged
  since; its one dependency `xmlchars`, by the same author, is MIT, 59 KB, with none of its
  own), the streaming XML parser for Excel sheets (decision 4, approved). `exceljs` uses it
  inside.
- Everything else exists: Node's `zlib`, postgres.js, ConnectRPC streaming, the export's
  token registry, and Electron's `dialog`.

## Commands

```
pnpm add saxes                                            # once (approved)
pnpm gen                                                  # after the .proto change
pnpm vitest run tests/import-*.test.ts
pnpm test --run && pnpm build && npx tsc -b && pnpm test:api
pnpm desktop:pack && xvfb-run -a node tests/desktop-smoke/smoke.mjs --exe release/linux-unpacked/pgconsole --out <dir> …
```

## Project Structure

```
server/lib/import/csv.ts, xlsx.ts, json.ts   the readers (rows of text or NULL, with row numbers)
server/lib/import/guess.ts                   type guessing for new tables
server/lib/import-file.ts                    preview, the transaction, batches, finding a bad row
server/lib/export-file.ts                    the token registry gains read tokens (preview many, import once)
server/services/query-service.ts             PreviewImportFile, ImportFromFile
server/lib/audit.ts                          auditImport (data.import)
proto/query.proto                            the two RPCs and their messages
desktop/import-file.ts, desktop/preload.ts, src/lib/desktop.ts   chooseImportFile (Open dialog)
src/components/sql-editor/ObjectTree.tsx     Import… for tables, Import into New Table… on Tables
src/components/sql-editor/ImportFileDialog.tsx   the dialog and the notices
tests/import-csv.test.ts, import-xlsx.test.ts, import-json.test.ts, import-guess.test.ts, import-file.test.ts
tests/desktop-smoke/smoke.mjs                + imports in the packaged app
```

## Testing Strategy

- **Readers (unit):**
  - CSV/TSV: quotes, `""` and empty fields, line breaks in quotes, CRLF/LF/CR, a BOM, a
    file that isn't UTF-8, delimiter detection, rows with the wrong number of fields,
    and every file the export writers produce (parsed back to the same values).
  - Excel: our own writer's files; files built like Excel's and LibreOffice's (shared
    strings, a styles part with date formats, the 1904 system, booleans, error cells,
    formula results, missing cells, blank rows); the zip read out of order.
  - JSON: digits kept, nesting, missing keys, refusals.
  - Guessing: each type and the order above.
- **RPC (real database, PGlite):**
  - each format into an existing table in each mode, and into a new table;
  - **round trip:** the all-types sample table, exported in CSV, TSV, JSON and Excel,
    imports into an empty copy with the same rows (`::text` of every row compared; Excel's
    empty text comes back NULL);
  - a bad value stops with the row and column, and the table (or its absence) is as before;
  - cancel rolls back; a used, expired or unknown token is refused; outside desktop mode
    both RPCs are refused; permissions are checked; each import is audited.
  - PGlite crashes on a statement of more than about 1,000 rows, and can't run `COPY` at
    all, so these tests keep batches small; the batch limits are a parameter for that.
- **Scale:** 1,000,000 rows from CSV and from Excel into a real Postgres (a scratch
  cluster from the installed packages, or PGlite with small batches), measuring the
  backend's memory.
- **Smoke (packaged app, Linux and Windows in CI):** the smoke table's CSV export imports
  into a new table and back into a copy with Replace; the values match. On Linux,
  LibreOffice, installed before the smoke step, saves a CSV fixture
  (`tests/desktop-smoke/import-fixture.csv`: text, numbers, dates, times, an empty cell)
  as `.xlsx`, and both files import with the same types and values. (A fixture, not the
  smoke table's export: that is written during the smoke test, and LibreOffice would
  round its 30-digit number.)

## Boundaries

- **Always:**
  - one transaction per import; a new table is created inside it;
  - quote every identifier, and pass values only as parameters;
  - check the permissions in assumption 2, and audit every import.
- **Ask first:**
  - any other dependency;
  - more formats or dialog options (encodings, NULL text, trimming);
  - views as targets; the import in the browser version.
- **Never:**
  - read a path the user didn't choose in the Open dialog, or write to the chosen file;
  - commit part of an import;
  - build SQL from file values or unquoted names;
  - hold a whole CSV file or Excel sheet in memory (JSON, up to 50 MB, is read whole).

## Success Criteria

1. **Four formats, both targets:** CSV, TSV, Excel and JSON import into an existing table
   and into a new table, with columns matched by name and changeable.
2. **Round trip:** a table exported to CSV, TSV, JSON or Excel and imported into an empty
   copy gives back the same rows; NULL and empty text stay apart in CSV, TSV and JSON.
3. **Modes:** Append adds the file's rows; Replace leaves exactly them; Upsert updates the
   rows whose key is in the file and adds the rest.
4. **New tables:** guessed types are shown and editable; the table exists only if the
   import completes.
5. **All or nothing:** a bad value stops the import with the row and column named, and
   nothing changes; Cancel stops within a second and nothing changes.
6. **Scale:** 1,000,000 rows import from CSV and from Excel, and the backend's memory
   grows by less than 200 MB.
7. **Files from elsewhere:** a sheet LibreOffice saved imports with the values its CSV
   has (in the Linux CI job).
8. **Safety:** the backend reads only files chosen in the Open dialog and never writes
   them; outside the desktop app the RPCs are refused; every import is audited.
9. **No regressions:** vitest, `pnpm build`, `pnpm test:api`, `tsc -b`, the strict check,
   touched-file lint and the smoke test on both systems pass, and the release workflow
   stays green.

## Release

`v0.5.0` ships data-import with the updater's **Try Again** on Linux
(SPEC-release-autoupdate.md decision 9), after your review.

## Decisions (2026-12-22)

1. **Batched `INSERT … SELECT FROM unnest(…)`, not `COPY`:** postgres.js 3.4.8 never
   settles a `COPY FROM STDIN` the server rejects and leaves its connection in an aborted
   transaction (porsager/postgres#1173, fixed only in 4.x). Measured on Postgres 16 here:
   `COPY` 600,000 rows/s, batched `INSERT` 250,000–285,000 rows/s. No dependency change.
2. **Three modes:** Append, Replace, Upsert (by primary key).
3. **New tables,** with types guessed from the data and editable, as Navicat does.
4. **Excel read with `saxes`** (new dependency, approved) by our own streaming reader;
   values as stored, dates as ISO text. (Planned with `fflate`'s inflate; Node's `zlib`
   replaced it after the scale test: `fflate` allocates a new buffer of up to a megabyte
   per chunk, which left over 100 MB of freed memory in the process at a million rows.)
5. **A small set of file options:** header row, CSV delimiter (detected, changeable),
   Excel sheet; UTF-8 only.
6. **JSON read whole,** up to 50 MB, with no new dependency. (Planned as 200 MB; the scale
   test measured JSON at about nine times its size in memory, 1.75 GB for 177 MB, so the
   limit came down, as the plan's risk table said it would.)
7. **Our own CSV parser** (no dependency), so `""` and an empty field stay apart, as
   decision 8 of data-export requires.
8. **The formula guard is removed on import** (CSV and TSV): a `'` followed by what Export
   would have guarded (optional spaces, then `=`, `+`, `-`, `@`, tab or CR) is dropped, so
   exported text comes back as it was (`+91…`, `-5`). Text that really starts with `'=`
   loses its `'`.

## Open Questions

None. Optional: a small sheet saved by Excel on your Windows PC (a few rows with text,
numbers, a date and an empty cell) would join the tests as a fixture; the tests don't
depend on it.
