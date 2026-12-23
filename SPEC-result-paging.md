# Spec: result-paging

Module of [CAPABILITY-MAP.md](CAPABILITY-MAP.md). Builds on the query-speed fix (ExecuteSQL's
batches of PostgreSQL text, 2026-12-23). Status: **Approved 2026-12-23** ("just make it fast
like pgAdmin"; the defaults below are pgAdmin's behaviour or keep today's).

## Objective

Large results show their first rows as fast as pgAdmin does. Today the page receives every row
of a result before it shows any: 2,000,000 rows × 10 columns take 21 s in the packaged app
(the database needs 2.9 s), and each such result keeps gigabytes in the window's memory until
its tab is closed. pgAdmin keeps the result on its server and sends the grid 1,000 rows at a
time. pgconsole will do the same with the grid's existing pages of 10,000 rows.

### User stories

1. I run `SELECT * FROM big_table` and see the first page of rows, the total row count and the
   page buttons as soon as the query has finished on the server, not after every row has
   reached the window.
2. I click page 2, 3 or 200 and its rows show at once.
3. Sorting a column and the grid's filter box still apply to the whole result, as today.
4. The Export menu still writes the whole result, as today.
5. Running several large queries doesn't make the app slow down or run out of memory.
6. Results of 10,000 rows or fewer behave exactly as today.

## Assumptions / decisions (defaults, after pgAdmin and today's behaviour)

1. **The backend keeps a large result whole,** as pgAdmin does: the query runs as today, its
   rows stay in the backend, and the page fetches the pages it shows. Not a cursor: the total
   is known at once, and sort, filter and Export keep working on every row. (Showing rows
   before the query finishes, with a cursor, can come later.)
2. **Large means more than 10,000 rows,** the grid's page size. Smaller results come whole in
   the first response, with no extra round trip, exactly as today.
3. **Pages stay 10,000 rows,** with the existing page buttons; only the shown page's rows are in
   the page's memory (plus staged edits).
4. **Sort and filter run in the backend over the whole kept result,** with the grid's current
   rules (filter: case-insensitive text match in any column; sort: numbers, booleans and
   dates by value, the rest as text), shared code in `src/lib/` so small results sorted in
   the page give the same order.
5. **Export** of a kept result fetches its rows page by page and writes the file as today.
6. **A kept result belongs to the user who ran it** and to its connection; fetching re-checks
   that user's `read` on the connection. Fetching isn't a new execution, so it isn't audited
   again (the query's `auditSQL` stays).
7. **The backend lets a kept result go** when its result tab or editor tab is closed, when the
   same result tab's query runs again, after 1 hour unused, or when kept results pass 1 GB
   (estimated from their values' length), oldest first. A page that's gone shows "This result
   is no longer kept. Run the query again."
   *As built:*
   - The size estimate counts what V8 spends on each row and string, not just the text.
     2,000,000 rows of 10 columns come to about 840 MB in Node 22, against 245 MB of text, so a
     second such result pushes out the first.
   - "Oldest first" means least recently used.
   - Closing a result tab (its ×, or a middle-click) releases its result. The tab to its right
     becomes active, else the one to its left. Its staged edits go without a prompt, as when
     its editor tab closes.
8. **Inline edits, staged changes, pinned rows and the row detail panel** keep working on the
   rows of the shown page; row numbers count from the start of the result. Each result tab
   keeps its own staged edits and filter while another editor tab, schema tab or database is
   shown (0.6.1).
9. **Desktop and browser alike.** MCP is unchanged (it caps its rows already).

## Design

- `server/lib/result-store.ts`: keeps results (`id`, owner, connection, columns, rows as arrays
  of text or null, size estimate, last use); `keep`, `rows(id, user, offset, limit, sort,
  filter)` (sorted or filtered orders cached per result while unchanged), `release`, the 1 GB
  and 1 hour limits.
- `ExecuteSQL`: when a statement's result has more than 10,000 rows, keep it and send the
  columns, the first 10,000 rows, `row_count` and a `result_id`; otherwise as today.
- New `FetchResultRows(result_id, offset, limit, sort_column, sort_descending, filter)` →
  rows, `matching_rows` (with a filter), or NotFound when the result is gone.
- New `ReleaseResult(result_id)`.
- `src/lib/result-rows.ts`: the grid's filter and sort rules, used by the page and the backend.
- `QueryResults.tsx`: for a kept result, the shown page's rows come from `FetchResultRows`
  (React Query, keyed by result, page, sort and filter); Export fetches every page; closing a
  result tab, re-running or closing the editor tab calls `ReleaseResult`.

## Success criteria

1. Packaged app, `SELECT * FROM perf_big` (2,000,000 rows × 10 columns, this machine): the first
   page in ≤ 4 s (21 s today); another page in ≤ 1 s; a sort or a filter over all rows in ≤ 5 s.
2. Results of ≤ 10,000 rows: the same requests and behaviour as today (tests).
3. After two 2,000,000-row runs the window's JS heap stays under 500 MB (3.3 GB measured today).
4. The limits in decision 7 hold (tests), and a gone result shows its message.
5. Another user can't fetch a kept result (TOML mode test); a user who lost `read` can't either.
6. Export from a kept result writes all its rows.
7. No regressions: vitest, `pnpm build`, `pnpm test:api`, `tsc -b`, lint on touched files, the
   smoke test on both systems.

## Testing

Vitest: the sort/filter rules; the store's limits, ordering and ownership; the RPCs on the
PGlite demo database (results above and below 10,000 rows). Headless Chrome against
`dist/server.mjs` for the grid; the packaged app for the timings and memory (criteria 1, 3).

## Boundaries

- Always: the IAM check on every fetch; the existing grid behaviour for small results.
- Ask first: new dependencies; changing the 10,000-row page or the 1 GB / 1 hour limits.
- Never: keep results on disk; let one user fetch another's result.
