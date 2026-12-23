# Implementation Plan: result-paging

Active module: `result-paging` ([SPEC-result-paging.md](../SPEC-result-paging.md), approved
2026-12-23). Index: [CAPABILITY-MAP.md](../CAPABILITY-MAP.md). Runs alongside `sql-files` and
`data-migration`. One commit per task on `feat/desktop-settings`.

## Tasks

- [ ] **Task 1: the grid's filter and sort rules in `src/lib/result-rows.ts`** (S). Move the
  rules out of `QueryResults.tsx` unchanged (filter: case-insensitive text in any column;
  sort: numeric, boolean and date types by value, else `localeCompare`), working on rows as
  arrays of text or null. Tests; the grid uses the module and behaves the same.
- [ ] **Task 2: the result store, `server/lib/result-store.ts`** (M). Keep, fetch a range with
  sort and filter (orders cached per result and sort/filter), release, owner and connection
  check, 1 hour unused, 1 GB oldest-first (size estimated from the values' length). Tests with
  a fake clock.
- [ ] **Task 3: ExecuteSQL keeps large results; `FetchResultRows` and `ReleaseResult`** (M).
  Proto, handlers, IAM `read` re-checked on each fetch, NotFound for a gone result; results of
  ≤ 10,000 rows unchanged. Tests on PGlite: 10,000 and 10,001 rows, sort, filter, another user,
  a released result. `pnpm gen` (local plugins if the registry is rate-limited).
- [ ] **Task 4: the grid fetches the shown page** (L). `QueryResults.tsx` and
  `src/hooks/useQuery.ts`: a kept result's page, sort and filter from `FetchResultRows`; row
  numbers from the result's start; staged edits, pinned rows and row detail on the shown page;
  Export fetches every page; release on closing a result tab, re-running it, closing the editor
  tab; "This result is no longer kept. Run the query again." Headless Chrome check against
  `dist/server.mjs` with a 2,000,000-row table (timings, heap after two runs, every flow above),
  in light and dark.
- [ ] **Task 5: docs and the packaged check** (S, mine). `.claude/CLAUDE.md` (QueryService, the
  store), `CAPABILITY-MAP.md`; the packaged app's timings and memory (success criteria 1, 3);
  smoke test; dry run.

## Checkpoints
- After Task 3: vitest, `tsc -b`, lint, `pnpm build`, `pnpm test:api`.
- After Task 4: criteria 1–6 in headless Chrome; then Task 5 in the packaged app.

## Shared files
`proto/query.proto`, `server/services/query-service.ts` (sql-files and data-migration add RPCs
at the end too), `src/hooks/useQuery.ts`.
