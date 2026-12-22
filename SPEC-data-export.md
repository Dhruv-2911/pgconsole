# Spec: data-export

Module of [CAPABILITY-MAP.md](CAPABILITY-MAP.md). Depends on nothing new: the object
tree, the results grid's export menu and the desktop shell exist. Status: **Approved
2026-12-22.**

## Objective

Export a whole table, or every row of a query, to a file, the way Navicat's and
Beekeeper's **Export** and **Download Full Resultset** do, and add Excel to the results
grid. Today the only export is the grid's, which writes the rows already loaded. **Select
Rows** loads 100, so a table can't be exported whole. A query's rows must all fit in the
app before they can be exported, and the grid can't tell NULL from empty text.

### User stories

1. I right-click a table in the object tree and choose **Export…**. I pick a format
   (CSV, TSV, JSON, Markdown, Excel or SQL `INSERT`), then a file in the Save dialog.
2. While it runs, a notice shows how many rows are written, with **Cancel**. When it is
   done it says how many rows went to which file, with **Show in Folder**.
3. A table of any size exports: rows are read in batches and written as they come, so
   memory stays flat.
4. If the table has more rows than Excel holds, the dialog warns me before I start, and
   an export that reaches the limit stops and tells me to use CSV.
5. A cancelled or failed export leaves no file behind, and a file I chose to replace is
   only replaced when the export completes.
6. In the results grid's **Export** menu I also get **Excel** for the loaded rows.
7. In the same menu, **Export Query to File…** runs the result's query again on the
   backend and writes all its rows, with the same dialog, Save dialog and notices, in
   any of the formats but SQL `INSERT`. It is offered for a single `SELECT` only, so a
   statement that changes data is never run twice.

## Scope

**In:**
- **Export…** in the object tree's context menu for tables, and **Export Query to File…**
  in the results grid's Export menu, in the desktop app.
- An export dialog (format only), the Save dialog, a progress notice with Cancel, and a
  completion notice with Show in Folder.
- Streaming writers for six formats, shared by the file exports and the grid: the
  existing CSV, TSV, JSON and Markdown, plus Excel (`.xlsx`) and SQL `INSERT`.
- A server-streaming RPC that reads a table or a query with a cursor, in a read-only
  transaction, and writes the file.
- Excel in the grid's export menu.
- Unit and RPC tests, and a smoke-test check in the packaged app.

**Out:**
- Views and materialized views in the object tree (decision 1; a query on one exports
  it); several tables at once; whole schemas or databases (that is `sql-files`).
- SQL `INSERT` for query exports: a query's result has no single table to insert into
  (Beekeeper leaves it out too).
- Options in the dialog: column choice, a WHERE filter, header on/off, separators,
  encodings, `CREATE TABLE` (decision 2).
- The browser version (`pgconsole.toml` servers): there the two file exports don't
  appear, because the server can't write to the user's disk. The grid's export keeps working
  there, with Excel added.
- Importing files: that is `data-import`.

## Assumptions

1. **Where it runs:** the desktop app only. The backend there is a process on the user's
   own computer, so it writes the file itself, as Beekeeper's utility process does.
2. **Permissions:** a table export needs `read` and `export`; a query export needs what
   running the query needs (`detectRequiredPermissions`) and `export`. Settings mode has
   no IAM, so the desktop app allows both; the read-only rules below still apply.
3. **Audit:** every export is recorded with `auditExport` (`data.export`), with the
   `SELECT` it ran, the row count and the format: on completion, and on failure or
   cancel with the rows written so far.
4. **One table, all columns, table order:** `SELECT * FROM "schema"."table"`, with the
   names quoted as identifiers, in the table's column order and without `ORDER BY`, as
   Navicat and Beekeeper do.
5. **A query export runs the result's own SQL** with the tab's `search_path`, as the
   editor ran it. It is the result shown in the grid, run again: rows changed since then
   are exported as they are now.
6. **Default file names:** `<schema>_<table>_<yyyy-mm-dd>.<ext>` and
   `query_<yyyy-mm-dd>.<ext>`.

## Design

### Reading

- **Connection:** its own, opened for the export and closed after it, as every RPC does
  (`withConnection`), so a long export doesn't hold up the editor.
- **Batches:** a server-side cursor (postgres.js `.cursor(1000)`), 1,000 rows a batch.
  Memory doesn't depend on the table's size.
- **Read-only:** the export runs in a `READ ONLY` transaction, so Postgres itself refuses
  any write, `nextval()` or `SELECT INTO` that a query might hide. (A data-modifying
  `WITH` is refused even earlier: `parseSql` doesn't give it kind `select`.)
- **Queries:** the SQL must parse (`parseSql`) as exactly one statement of kind
  `select`. Anything else is refused before it runs.
- **Values as Postgres prints them:** rows are read unparsed (postgres.js `.raw()`), as the
  text Postgres sends, which is exactly what `psql` and `COPY` show. Nothing is rounded
  or moved to another time zone, `bytea` comes out as `\x…` hex, and NULL stays NULL.
  The column types come with the result, and each writer uses them where its format has
  types.

### Formats

| Format | Rules |
|---|---|
| CSV / TSV | Header row; RFC 4180 quoting (papaparse), comma or tab; NULL an empty field and empty text `""`, as `COPY … CSV` writes them (decision 8; the grid's own export writes both empty, as it can't tell them apart). Text starting with `=`, `+`, `-`, `@`, tab or CR gets a leading `'`, as the grid's export does now. |
| JSON | One array of objects, streamed. Repeated column names (`id`, `id`) become `id`, `id_2`. Integers and floats are numbers (NaN and ±Infinity become strings); `numeric` is written as a number with all its digits; booleans are `true`/`false`; `json`/`jsonb` are nested; everything else is a string; NULL is `null`. |
| Markdown | The grid's table format: header, `---` row, `\|` escaped, newlines as spaces, NULL as `null`. |
| Excel (`.xlsx`) | One sheet named after the table, or `query` (31 characters at most), with a header row. Numbers are number cells when Excel keeps them exact (15 significant digits), otherwise text. Booleans are TRUE/FALSE. Everything else is text, NULL an empty cell. Characters XML can't hold are removed. A value over Excel's 32,767-character cell limit is cut to it, and the completion notice says how many were cut. |
| SQL `INSERT` | Navicat style (decision 3): one statement per row, `INSERT INTO "schema"."table" ("a", "b") VALUES (1, 'it''s');`. Numbers and booleans are unquoted, NULL is `NULL`, and everything else is a quoted literal with `'` doubled. No `CREATE TABLE` (decision 2). |

**Shared by all exports:** the writers take a column list, then rows one at a time,
and give chunks of text or bytes. Table and query exports write the chunks to the file.
The grid collects them into a download, as it does now.

**Excel without loading the file into memory:** the workbook is a zip of a few XML files.
`fflate` streams the zip, and the sheet is written row by row with inline strings, so
there is no shared-strings table to hold.

### The file and the desktop bridge

1. The dialog asks the main process for a file: `pgconsoleDesktop.chooseExportFile()`
   shows the native Save dialog, filtered to the format's extension.
2. The main process gives the backend the chosen path over the existing message port,
   under a one-time token, and the page gets only the token and the file name. The RPC
   writes nowhere but the path a token names, and each token works once, within 10
   minutes. The page can't make the backend write anywhere else.
3. The backend writes to `<file>.part` next to the chosen file and renames it over the
   file when the export completes. On cancel or failure it deletes the `.part`.
4. **Show in Folder** asks the main process to show the file of a completed token.

### RPC (`proto/query.proto`, QueryService)

`ExportToFile(connection_id, source, format, file_token)`, where `source` is a table
(`schema`, `table`) or a query (`sql`, `search_path`), streams:
- progress messages (rows written), about twice a second;
- a final message with the row count, the file name and the number of Excel cells cut.

The rules:
- **Cancel:** aborting the call stops the export after the current batch and deletes the
  `.part` file.
- **Errors:** the database's message, a permission error, "Excel holds at most 1,048,575
  rows; export as CSV", "Only a single SELECT can be exported to a file", SQL `INSERT`
  asked for a query, or an unknown or used token.
- **Where it works:** only when the server runs as the desktop backend (`--desktop`).
  Anywhere else it is refused.

### UI

- **Object tree** (`ObjectTree.tsx`): **Export…** in a table's context menu, shown when
  the app is the desktop app and the user has `export`.
- **Export dialog:** the table's name (or "Query results") and the formats as a list.
  - When Excel is chosen and the table's estimated row count (`GetTableInfo`) is over the
    limit, it warns: "This table has about N rows; Excel holds at most 1,048,575. Choose
    CSV to export all of them."
  - **Export** opens the Save dialog. Closing the Save dialog changes nothing.
- **Progress notice:** "Exporting public.orders: 120,000 rows" (or "Exporting query
  results: …") with **Cancel**.
- **When it finishes:** "Exported 1,204,331 rows to orders.csv" with **Show in Folder**,
  or the error.
- **Results grid:**
  - **Excel** added to the **Export** menu, using the column types the grid already has
    for number cells.
  - **Export Query to File…** below them, in the desktop app with `export`, when the
    result's SQL is a single `SELECT`. It opens the same dialog without SQL `INSERT` and
    without the row estimate; an export that reaches Excel's limit still stops with the
    message.

## Tech Stack

- **One new dependency: `fflate`** (MIT, no dependencies, 0.8 MB unpacked, maintained),
  to stream the `.xlsx` zip (decision 7, approved). It is already in the tree through another package.
- Everything else exists: postgres.js cursors, papaparse, ConnectRPC streaming, and
  Electron's `dialog` and `shell`.

## Commands

```
pnpm add fflate                                           # once (approved)
pnpm gen                                                  # after the .proto change
pnpm vitest run tests/export-*.test.ts
pnpm test --run && pnpm build && npx tsc -b && pnpm test:api
pnpm desktop:pack && xvfb-run -a node tests/desktop-smoke/smoke.mjs --exe release/linux-unpacked/pgconsole --out <dir> …
```

## Project Structure

```
src/lib/export/            the six streaming writers (from src/lib/export-csv.ts), shared with the server
server/lib/export-file.ts  read-only cursor read, writer, .part file and rename, token registry
server/services/query-service.ts   ExportToFile
proto/query.proto          ExportToFile and its messages
server/index.ts            export-file tokens from the main process
desktop/main.ts, desktop/preload.ts, src/lib/desktop.ts   chooseExportFile, showInFolder
src/components/sql-editor/ObjectTree.tsx         Export… for tables
src/components/sql-editor/ExportFileDialog.tsx   the dialog and the notices
src/components/sql-editor/QueryResults.tsx       Excel and Export Query to File… in the grid's menu
tests/export-formats.test.ts, tests/export-file.test.ts
tests/desktop-smoke/smoke.mjs                    + table and query exports in the packaged app
```

## Testing Strategy

- **Unit (writers):** each format with NULL, empty text, quotes, newlines, `|`, Unicode,
  text starting with `=`, a 30-digit `numeric`, NaN, `bytea`, `json`, arrays, timestamps
  with time zones, and over-long text for Excel.
  - The `.xlsx` is unzipped and its XML checked.
  - The SQL output is run against a real database (PGlite, already a dependency), and the
    rows it inserts must equal the source rows.
- **RPC (real database):**
  - a 10,000-row table exports in every format, and the CSV matches Postgres's own text
    for each value;
  - cancel deletes the `.part` and leaves an existing file untouched;
  - a used, expired or unknown token is refused, and nothing is written;
  - outside desktop mode the RPC is refused;
  - the Excel limit stops the export (with the limit lowered in the test);
  - each export is audited.
- **Query exports (real database):**
  - a query with a `WHERE` and a join exports exactly the rows the editor shows, with
    real NULLs in JSON and repeated column names renamed;
  - the tab's `search_path` is used;
  - `INSERT`, `UPDATE`, two statements and SQL `INSERT` as the format are refused before
    anything runs;
  - `SELECT nextval(…)` and `SELECT … INTO` fail in the read-only transaction, change
    nothing and leave no file; `WITH d AS (DELETE … RETURNING *) SELECT …` is refused
    before it runs, and the read-only transaction stops it too (an engine-level test).
- **Scale:** 1,000,000 rows to CSV and to Excel while the backend's memory is measured.
- **Smoke (packaged app, Linux and Windows in CI):** right-click the smoke table →
  Export… → CSV and Excel, with the Save dialog replaced by a fixed path. Check the files,
  then the grid's Excel export and **Export Query to File…** for a filtered query.

## Boundaries

- **Always:**
  - read with a cursor on the export's own connection, in a `READ ONLY` transaction;
  - write to `.part` and rename on completion;
  - quote every identifier;
  - check the permissions in assumption 2, and audit every export.
- **Ask first:**
  - any other dependency;
  - more formats or dialog options;
  - views and materialized views;
  - the export in the browser version.
- **Never:**
  - run again any query that isn't a single `SELECT`;
  - write a path the user didn't choose in the Save dialog;
  - hold a whole table in memory;
  - build SQL from unquoted names;
  - leave a partial file after a cancel or failure.

## Success Criteria

1. **Whole tables, every format:** right-click a table → Export… writes the whole table in
   each of the six formats, not the loaded rows. The CSV's values equal Postgres's own
   text for the table (`COPY … CSV`), apart from the formula guard.
2. **SQL round trip:** the SQL file, run into an empty copy of the table, gives back the
   same rows.
3. **Scale:** 1,000,000 rows export to CSV and to Excel, and the backend's memory grows
   by less than 200 MB.
4. **Progress and cancel:** progress shows rows; Cancel stops within a second. A cancelled
   or failed export leaves no file, and a replaced file changes only on completion.
5. **Excel:** the dialog warns when the estimate is over the limit; reaching the limit
   stops with the message; the `.xlsx` opens in LibreOffice Calc (checked in the Linux CI
   job: converted back to CSV without a window, it matches the CSV export).
6. **Grid:** the grid's Export menu has Excel; the existing four formats work as before.
   **Export Query to File…** writes every row of a filtered query, with real NULLs, in the
   five formats; a statement that isn't a single `SELECT`, or a `SELECT` that would
   write, is refused or fails, and changes nothing.
7. **Safety:** the backend writes only to paths chosen in the Save dialog; outside the
   desktop app the RPC is refused.
8. **No regressions:** vitest, `pnpm build`, `pnpm test:api`, `tsc -b`, the strict check,
   touched-file lint and the smoke test on both systems pass, and the release workflow
   stays green.

## Decisions (2026-12-21, 2026-12-22)

1. **Tables only** get **Export…** in the object tree.
2. **Format only** in the dialog, with fixed defaults: header row on, comma for CSV, no
   `CREATE TABLE`.
3. **SQL `INSERT`, Navicat style:** one statement per row, with the schema-qualified
   table and the column list in table order.
4. **Excel's row limit:** warn before starting, and stop with a message when reached.
5. **Query results too:** **Export Query to File…** runs a result's single `SELECT` again on
   the backend and writes all its rows, in every format but SQL `INSERT`.
6. **The grid's own export** (the loaded rows) gets Excel only. Exact NULLs come from
   **Export Query to File…**, and SQL `INSERT` from whole tables.
7. **`fflate` writes Excel**, with our own streaming sheet writer: it scales at any row
   count and adds no dependencies of its own. The Excel reader is chosen in
   `data-import`'s spec (`fflate` with `saxes`, or `exceljs`'s streaming reader).
8. **NULL and empty text in CSV/TSV files** (2026-12-22, at the Checkpoint C review):
   empty text is written as `""` and NULL as an empty field, as `COPY … CSV` does, so a
   file export keeps them apart. The grid's own export is unchanged, and Excel keeps no
   cell for either.

## Open Questions

None. The Excel library (decision 7) and the grid's own export (decision 6) were the
last two.
