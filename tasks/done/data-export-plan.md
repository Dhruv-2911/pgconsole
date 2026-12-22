# Implementation Plan: data-export

Active module: `data-export` ([SPEC-data-export.md](../../SPEC-data-export.md), approved
2026-12-22). Index: [CAPABILITY-MAP.md](../../CAPABILITY-MAP.md). Previous module:
[done/release-autoupdate-plan.md](release-autoupdate-plan.md).
Detailed tasks: [data-export-todo.md](data-export-todo.md). Archive both files to `tasks/done/` when the module is done.

Status: **Approved 2026-12-22.** One commit per task on
`feat/desktop-settings`. Pushes are CI dry runs. Shipping it in a release (a `v0.4.0`
tag) is your call after the review and is not a task here.

## Overview

1. **Writers, test-first:** the six formats as streaming writers in `src/lib/export/`.
   CSV, TSV, JSON and Markdown keep the grid's exact output; SQL `INSERT` is new. Each
   writer takes Postgres text values with a type category.
2. **Excel:** a streaming `.xlsx` writer on `fflate` (added here), and **Excel** in the
   results grid's Export menu. The first piece you can use.
3. **The export engine and its RPC:**
   - `server/lib/export-file.ts` reads a table or a single `SELECT` with a read-only
     cursor and writes `<file>.part`, renamed on completion;
   - `ExportToFile` streams progress, with every refusal in the spec;
   - tests run against PGlite.
4. **The desktop bridge:**
   - `chooseExportFile()` shows the Save dialog in the main process, which sends the path
     to the backend under a one-time token;
   - `showInFolder()`;
   - the backend's token registry, fed from the message port.
5. **Table export UI:** **Export…** on tables in the object tree, the export dialog with
   the Excel estimate warning, the progress notice with Cancel, and the completion notice
   with Show in Folder.
6. **Query export UI:** **Export Query to File…** in the grid's Export menu, for a single
   `SELECT`, with the `search_path` the result ran with.
7. **Smoke test and CI:**
   - the packaged app exports the smoke table (CSV, Excel), the grid to Excel, and a
     filtered query;
   - the Linux job opens the `.xlsx` in LibreOffice Calc without a window;
   - dry runs until green.

## Architecture Decisions

- **One value model for every writer:** columns carry a category (`integer`, `float`,
  `numeric`, `boolean`, `json`, `text`). Rows are arrays of `string | null` holding
  Postgres's own text.
  - The server maps the result's type OIDs to categories (built-in OIDs; anything else is
    text).
  - The grid passes every column as `text` with `""` for NULL, so its CSV, TSV, JSON and
    Markdown stay byte-identical to today, and `tests/export.test.ts` keeps passing
    unchanged.
  - Excel from the grid uses the grid's type names for number cells.
- **Writers are push-based and synchronous:** `begin(columns)`, `row(values)` and `end()`
  each return chunks (`Uint8Array`). The server writes the chunks to the file with
  backpressure; the grid concatenates them into a Blob. No Node or DOM types in
  `src/lib/export/`, so the server bundle and the page share it.
- **Reading, proven by a spike (2026-12-22, PGlite):**
  - `sql.begin('read only', tx => tx.unsafe(q).raw().cursor(1000))` returns batches of
    raw text with the column type OIDs; a 30-digit `numeric`, `\x00ff` and NULL come back
    exact;
  - `nextval()`, a `DELETE` hidden in a `WITH`, and `SELECT … INTO` are refused by
    Postgres in the read-only transaction, and nothing changes.
- **Desktop-only by construction:** the token registry exists only when the server runs
  as the desktop backend, and `ExportToFile` refuses when there is none. Tests create a
  registry directly.
- **The main process owns paths:** the page gets a token and a file name, never a path to
  send back. The main process keeps token → path for **Show in Folder**. The backend
  accepts each token once, within 10 minutes, and only through the message port.
- **The grid's search path:** a result keeps the `search_path` it ran with, next to its
  SQL, so **Export Query to File…** runs what the editor ran.

## Task List

### Phase 1: Formats
- [x] Task 1: Streaming writers for CSV, TSV, JSON, Markdown (unchanged output) and SQL `INSERT`
- [x] Task 2: Excel writer on `fflate`, and Excel in the grid's Export menu

### Checkpoint A: Formats
- [x] vitest (the existing `tests/export.test.ts` unchanged and passing), `pnpm build`, `tsc -b`, touched-file lint (vitest 884)
- [x] The SQL output, run into PGlite, gives back the source rows; the `.xlsx` unzips into well-formed XML; the grid's Excel export downloads in the dev app (checked in the packaged app: smoke 20/20 against the PGlite stand-in, and `openpyxl` reads the file)

### Phase 2: The engine
- [x] Task 3: `export-file.ts` and the `ExportToFile` RPC, tested against PGlite
- [x] Task 4: The desktop bridge: Save dialog, one-time tokens, Show in Folder

### Checkpoint B: Engine
- [x] vitest, `pnpm build`, `pnpm test:api`, `tsc -b`, the strict check, touched-file lint (vitest 921)
- [x] 1,000,000 rows to CSV and Excel with the backend's memory growth under 200 MB (the scale test, run locally: CSV growth 87 MB, Excel 4 MB)
- [x] In the packaged app, `ExportToFile` called from the page's console with a token from `chooseExportFile()` writes the file; a second call with the same token is refused (12/12 bridge checks; smoke 20/20)

### Phase 3: The UI
- [x] Task 5: Table export: Export… in the object tree, the dialog, the notices
- [x] Task 6: Query export: Export Query to File… in the grid
- [x] Task 7: Smoke checks in the packaged app, LibreOffice in the Linux job; dry runs

### Checkpoint C: Complete
- [x] A dry run is green on both systems with the new smoke checks and the LibreOffice check (run 50989093771; after decision 8, run 50993564626)
- [x] All 8 spec success criteria checked, with evidence; `CAPABILITY-MAP.md` and `.claude/CLAUDE.md` updated; branch pushed (criterion 1's NULL and empty text in CSV settled at the review: decision 8)
- [x] **Human review** (approved 2026-12-22; shipped in `v0.4.0`: tag run 51006563265 green, smoke 23/23 and update 7/7 on both systems, `check-deb.sh` on all three images; the draft's packages match their SHA-256 files and `latest.yml` / `latest-linux.yml` their SHA-512s and sizes)

## Parallelization

Done in order in one session. Task 2 needs Task 1's interface, Task 3 needs both, Task 5
needs Tasks 3 and 4, and Task 6 needs Task 5's dialog. Task 4 could be built alongside
Task 3, but both touch `server/index.ts`, so they stay sequential.

## Risks and Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| A hand-written `.xlsx` that Excel or LibreOffice calls corrupt | High | The smallest valid package (content types, rels, workbook, one sheet, inline strings; no styles); XML well-formedness in unit tests; LibreOffice converts it in the Linux CI job; Excel's own check on your Windows machine at review |
| Renaming `.part` over a file that is open in Excel fails on Windows | Med | The rename error is shown as the export's error ("close the file and export again"), and the `.part` is deleted |
| PGlite differs from real Postgres in cursors or read-only transactions | Med | The spike passed on PGlite; the smoke test runs the exports against real Postgres (17 on Windows, 16 on Linux) in CI |
| Local runs of the packaged app need a database, and the `pgc-test` container and its image were removed | Med | Local checks use a PGlite server started from a scratchpad script (no download); the seed's roles and second database become the PGlite defaults there. Real Postgres runs in CI. If PGlite falls short, I ask before pulling a Postgres image again |
| The progress notice floods the page with updates | Low | The server sends progress at most twice a second |
| A backend restart (after a crash) loses unused tokens | Low | A token is used right after the Save dialog; if it's gone, the export says so and the user exports again |
| The grid's CSV guard also prefixes negative numbers (query values reach the grid as strings, so `-5` becomes `'-5`) | Low | Already true today, and `tests/export.test.ts` pins the grid's output, so it stays as is. Table and query exports apply the guard to text columns only |

## Open Questions

None.
