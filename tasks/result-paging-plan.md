# Implementation Plan: result-paging

Active module: `result-paging` ([SPEC-result-paging.md](../SPEC-result-paging.md), approved
2026-12-23). Index: [CAPABILITY-MAP.md](../CAPABILITY-MAP.md). Runs alongside `sql-files` and
`data-migration`. One commit per task on `feat/desktop-settings`.

## Tasks

- [x] **Task 1: the grid's filter and sort rules in `src/lib/result-rows.ts`** (S). Move the
  rules out of `QueryResults.tsx` unchanged (filter: case-insensitive text in any column;
  sort: numeric, boolean and date types by value, else `localeCompare`), working on rows as
  arrays of text or null. Tests; the grid uses the module and behaves the same.
- [x] **Task 2: the result store, `server/lib/result-store.ts`** (M). Keep, fetch a range with
  sort and filter (orders cached per result and sort/filter), release, owner and connection
  check, 1 hour unused, 1 GB oldest-first (size estimated from the values' length). Tests with
  a fake clock.
- [x] **Task 3: ExecuteSQL keeps large results; `FetchResultRows` and `ReleaseResult`** (M).
  Proto, handlers, IAM `read` re-checked on each fetch, NotFound for a gone result; results of
  ≤ 10,000 rows unchanged. Tests on PGlite: 10,000 and 10,001 rows, sort, filter, another user,
  a released result. `pnpm gen` (local plugins if the registry is rate-limited).
- [x] **Task 4: the grid fetches the shown page** (L). `QueryResults.tsx` and
  `src/hooks/useQuery.ts`: a kept result's page, sort and filter from `FetchResultRows`; row
  numbers from the result's start; staged edits, pinned rows and row detail on the shown page;
  Export fetches every page; release on closing a result tab, re-running it, closing the editor
  tab; "This result is no longer kept. Run the query again." Headless Chrome check against
  `dist/server.mjs` with a 2,000,000-row table (timings, heap after two runs, every flow above),
  in light and dark.
- [x] **Task 5: docs and the packaged check** (S, mine). `.claude/CLAUDE.md` (QueryService, the
  store), `CAPABILITY-MAP.md`; the packaged app's timings and memory (success criteria 1, 3);
  smoke test; dry run.
- [x] **Task 6: close buttons on result tabs** (S). An × on each result tab (on hover, named
  "Close result <title>") and middle-click; the tab to the right becomes active, else the one to
  the left; the kept result goes by the existing release path, with no prompt for staged edits
  (as closing the editor tab). Evidence: `tests/result-tabs.test.ts` (10 tests: the next active
  tab, the last tab, one release per closed kept result, none for one already released or sent
  whole); headless Chrome on `dist/server.mjs` (settings mode, `perf`): `SELECT * FROM perf_big`
  and a 200,000-row query kept side by side; closing the first sent one `ReleaseResult` and its
  id then gave `not_found`, the other still paged; closing the last (middle-click) released it
  and showed "Run a query to see results"; light and dark. Results sent whole sent no
  `ReleaseResult`.
- [x] **Task 7: 0.6.1 fixes to the result tabs** (S). Each result tab keeps its own staged edits
  and filter, held by `EditorArea` (`hooks/useResultTabGridState.ts`), which stays mounted while
  `QueryResults` goes with a schema tab or a database without query tabs; a result tab's state
  goes only with the tab (`liveResultTabIds`, `pruneResultTabState`). The editor tab's × is
  named "Close <name>" and shows on keyboard focus; the result tab bar's underline is
  `bg-primary`. Evidence: `tests/result-tabs.test.ts` (13 tests); packaged app
  (`check-tabs.mjs`, alpha cluster, 8/8): a staged delete in one result tab and a filter in
  another, each tab's own filter, the delete still staged after another editor tab, another
  database and a table's schema tab, the × names, the underline's colour, then Discard (the
  table kept its 3 rows). Vitest 1,471 passed, 50 skipped; `tsc -b`, the build and `test:api`
  pass; lint 34 findings, none new.

**Packaged app** (`time-paging.mjs`, alpha cluster PG 16, `perf_big` with 2,000,000 rows × 10
columns):

| Measure | Result | Target |
|---|---|---|
| First page | 3.33 s | ≤ 4 s |
| Second run, in a new tab | 3.32 s | ≤ 4 s |
| Page change | 0.15–0.16 s | ≤ 1 s |
| Sort `id` ascending / descending | 0.40 / 0.33 s | ≤ 5 s |
| Sort `name` (text, "customer 1", "customer 10", …) | 0.43 s | ≤ 5 s |
| Filter "99999" (353 of 2,000,000 rows, with the 300 ms debounce) | 0.84 s | ≤ 5 s |
| Window JS heap after two runs (3.3 GB before this module) | 34 MB | < 500 MB |

The backend's working set was 175 MB before, 1,222 MB after one kept result and 1,693 MB after
two. The second result pushes out the first, and garbage collection catches up later.

Agent's headless-Chrome numbers, before → after:

| Measure | Before | After |
|---|---|---|
| First page | 9.7 s | 3.0 s |
| Page heap | 1,190 MB | 31 MB |

Export of all 2,000,000 rows took 17 s. Rebased onto the sql-files UI: vitest 1,351 passed,
41 skipped; `tsc -b`, the build and `test:api` pass; lint went from 47 to 34 findings, none new.

## Checkpoints
- After Task 3: vitest, `tsc -b`, lint, `pnpm build`, `pnpm test:api`.
- After Task 4: criteria 1–6 in headless Chrome; then Task 5 in the packaged app.

## Shared files
`proto/query.proto`, `server/services/query-service.ts` (sql-files and data-migration add RPCs
at the end too), `src/hooks/useQuery.ts`.
