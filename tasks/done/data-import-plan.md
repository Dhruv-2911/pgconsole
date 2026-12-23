# Implementation Plan: data-import

Active module: `data-import` ([SPEC-data-import.md](../../SPEC-data-import.md), approved
2026-12-22). Index: [CAPABILITY-MAP.md](../../CAPABILITY-MAP.md). Previous module:
[done/data-export-plan.md](data-export-plan.md).
Detailed tasks: [data-import-todo.md](data-import-todo.md). Archive both files to `tasks/done/` when the module is done.

Status: **Approved 2026-12-22.** One commit per task on `feat/desktop-settings`.
Pushes are CI dry runs. Shipping it (`v0.5.0`, with the updater's Try Again already on the
branch as 1fc6dbb) is your call after the review and is not a task here.

## Overview

1. **Readers, test-first:** CSV/TSV (our own streaming parser), Excel (`fflate` + `saxes`,
   reading the zip's parts in the order needed), JSON (whole file, digits kept), and type
   guessing for new tables. Each reader gives a header and rows of `string | null` with
   the row number the user would look for.
2. **The import engine:** preview a file; import it into an existing or new table in one
   transaction, in batches of `INSERT … SELECT FROM unnest(…)`, with Append, Replace or
   Upsert, finding the bad row and column when a batch fails, and rolling back on cancel.
3. **The RPCs:** `PreviewImportFile` and `ImportFromFile` (streaming progress), desktop
   only, with permissions, read tokens and `auditImport`.
4. **The desktop bridge:** `chooseImportFile()` shows the Open dialog in the main process,
   which hands the backend the path under a token. The preview can use it until the
   import does.
5. **Import into an existing table:** **Import…** in a table's context menu, the dialog
   (file, columns and mode), the progress and completion notices.
6. **Import into a new table:** **Import into New Table…** on the **Tables** heading, with
   the table's name and each column's name and guessed type editable.
7. **Smoke test, CI and docs:** the packaged app imports into a new table and back into
   a copy; on Linux a sheet LibreOffice saved imports too; dry runs until green.

## Architecture Decisions

- **One row model for every reader:** a header (names) and rows of
  `{ row: number, values: (string | null)[] }`. Values are the text Postgres will convert
  (as `COPY` would). Excel's and JSON's own types are written as text the guesser
  recognises (dates as `yyyy-mm-dd`, booleans as `true`/`false`, nested JSON as JSON text).
- **Readers live on the server** (`server/lib/import/`): only the backend reads files.
  The preview reaches the page through its RPC.
- **Excel without unzipping in order:** a small `zip.ts` reads the end-of-central-directory
  record and the central directory, then inflates any one part as a stream from its
  offset (stored or deflated, with or without data descriptors). `xlsx.ts` reads the
  workbook, its relationships, the styles and the shared strings, then streams the sheet
  through `saxes`.
- **Loading, proven by a spike (2026-12-22):** `INSERT … SELECT u.a::<type> … FROM
  unnest($1::text[], …)` runs on Postgres 16 at 250,000–285,000 rows/s, and on PGlite
  with up to about 1,000 rows a statement (more crashes PGlite, as `COPY` always does).
  Batch limits (rows and bytes) are a parameter: 1,000 rows / 1 MB by default, smaller in
  the PGlite tests.
- **Bad rows:** a `SAVEPOINT` before each batch; on failure, the batch's rows one by one,
  then the failing row's values one by one (`SELECT $1::<type>`), each under its own
  savepoint. Then the whole transaction rolls back.
- **Tokens:** the export's registry gains `peek()` and a lifetime parameter. A second
  instance holds import tokens (30 minutes): the preview peeks, the import takes. The
  main process sends `import-file` messages, acknowledged as `import-file-added`, like
  the export's. An export token can't be used to import, or the reverse.
- **Desktop-only by construction:** both RPCs refuse when the import registry isn't set,
  as `ExportToFile` does. Tests create a registry directly.

## Task List

### Phase 1: Readers
- [x] Task 1: CSV/TSV reader (our own streaming parser), with the formula guard removed
- [x] Task 2: Excel reader on `fflate` + `saxes` (adds `saxes`)
- [x] Task 3: JSON reader and type guessing

### Checkpoint A: Readers
- [x] vitest, `pnpm build`, `tsc -b`, touched-file lint
- [x] Every file the export writers produce (CSV, TSV, JSON, Excel) reads back to the values written; Excel-like and LibreOffice-like workbooks read as the spec says (vitest 1014 passed; pnpm build OK; real LibreOffice files are checked in CI by Task 9 (not installed locally))

### Phase 2: The engine
- [x] Task 4: The import engine (`import-file.ts`), tested against PGlite, with the round trip
- [x] Task 5: `PreviewImportFile` and `ImportFromFile`, read tokens, `auditImport`
- [x] Task 6: The desktop bridge: Open dialog and import tokens

### Checkpoint B: Engine
- [x] vitest, `pnpm build`, `pnpm test:api`, `tsc -b`, the strict check, touched-file lint (vitest 1065 passed; build, test:api, tsc -b, strict check and lint clean)
- [x] 1,000,000 rows import from CSV and from Excel (shared strings) with the backend's memory growth under 200 MB (scale test, run locally against a scratch Postgres cluster) (scale test on PG16: CSV 105 MB, Excel 129 MB alone (was 359 MB before zlib + UTF-8 shared strings); JSON measured at ~9x its size, so its limit is now 50 MB (49 MB file: 384 MB))
- [x] In the packaged app, the RPCs called from the page's console with a token from `chooseImportFile()` preview and import the file; the token then is refused

### Phase 3: The UI
- [x] Task 7: Import into an existing table: Import…, the dialog, the notices
- [x] Task 8: Import into a new table: Import into New Table…, names and types
- [x] Task 9: Smoke checks in the packaged app, LibreOffice's `.xlsx` in the Linux job, docs; dry runs

### Checkpoint C: Complete
- [x] A dry run is green on both systems with the new smoke checks (run 51057656443)
- [x] All 9 spec success criteria checked, with evidence; `CAPABILITY-MAP.md` and `.claude/CLAUDE.md` updated; branch pushed (evidence in todo.md, Task 9)
- [ ] **Human review**

## Parallelization

Done in order in one session. Tasks 1–3 are independent of each other, but Task 4 needs
their row model, Task 5 needs Task 4, Task 6 touches `server/index.ts` like Task 5, and
the UI needs both. Tasks 7 and 8 share the dialog.

## Risks and Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| Real workbooks differ from our test files (rich-text shared strings, `t="str"` results, custom date formats such as `[$-409]d-mmm-yy`, the 1904 system) | High | Fixtures built from the ECMA-376 structures Excel and LibreOffice write; a date-format rule covering the built-in IDs (14–22, 45–47) and custom codes with d/m/y/h/s outside quotes and brackets; a workbook LibreOffice saves is imported in the Linux CI job; your Excel-saved sheet as a fixture if you send one |
| Zip variants: zip64 records, stored parts, data descriptors | Med | `zip.ts` handles stored and deflated parts and data descriptors (our own writer uses them); zip64 is read when present; anything else is refused as "not an Excel workbook" |
| Shared strings dominate memory on big workbooks (LibreOffice and Excel store all text there) | Med | The scale test uses a shared-strings workbook, so the 200 MB criterion covers it |
| PGlite crashes on statements over about 1,000 rows and can't run `COPY` | Med | Batch limits are a parameter and the PGlite tests use small ones; the scale test and the CI smoke test run against real Postgres |
| A savepoint per batch slows big imports | Low | Measured in the scale test; one savepoint per 1,000 rows |
| A JSON file near 200 MB uses a lot of memory when parsed whole | Med | The limit is checked before reading; the scale test measures a 200 MB JSON and the result is reported (the limit drops if it's too costly). **Measured:** about 9× the file (177 MB → 1.75 GB), so the limit is now 50 MB (about 430 MB) |
| The guessed type is wrong for a row after the first 1,000 | Low | Types are editable; the error names the row and column and suggests `text` |
| Upsert with one key twice in a batch | Low | The message gives the batch's rows and Postgres's text, as the spec says |
| Local runs of the packaged app need a real database | Med | A scratch Postgres 16 cluster from the installed packages, in the scratchpad on its own port (55440), stopped after each use; your system clusters aren't touched |

## Open Questions

None.
