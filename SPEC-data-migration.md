# Spec: data-migration

Module of [CAPABILITY-MAP.md](CAPABILITY-MAP.md). Builds on `data-export` (reading a table
with a cursor in a read-only transaction), `data-import` (loading rows with batched
`INSERT … SELECT FROM unnest(…)`) and `server-connections` (servers and their databases).
Status: **Approved 2026-12-23** (your answers: 1A, 2A, 3A, 4A, 5A, and the browser version
too, as assumption 1 says; see Decisions).

## Objective

Copy tables, with their structure and their data, from one database to another, the way
Navicat's **Data Transfer** and DBeaver's database-to-database transfer do. The target can
be on another server, on the same server, or another schema of the same database. Today
the only way is to export each table to a file and import it again, one table at a time,
which brings no keys, indexes, sequences or foreign keys.

### User stories

1. I choose **Tools → Data Migration…**, or right-click the **Tables** heading and choose
   **Data Migration…**, which fills in the database and schema I'm looking at.
2. **Source and target:** I pick the source server, database and one or more schemas, and
   the target server and database. Each source schema goes to a target schema of the same
   name, which I can change (to copy `public` into `public_copy` in the same database).
   **Swap** exchanges source and target.
3. **Tables:** I see each source schema with its tables, each with a checkbox, its
   estimated row count, and whether a table of that name already exists in the target. A
   schema's checkbox selects or clears all its tables; **Select All** and **Deselect All**
   do it for everything; a filter box narrows the list. Nothing is selected until I select
   it, as in Navicat.
4. **Options:** copy the structure, the data, or both (both by default); what to do with a
   table that already exists in the target (**Skip**, **Append**, **Replace rows**, **Drop
   and recreate**; one choice for the run, which I can change for single tables); and
   **Continue on error** (off).
5. **Review:** before anything runs, a summary says which tables will be created,
   appended, replaced, recreated or skipped; the types and sequences that come with them;
   the foreign keys that can't be made; and what in the source schemas isn't copied
   ("3 views, 5 functions, 2 triggers aren't copied"). Problems that would stop the run (a
   type the target lacks, a column an existing table lacks) are listed, and **Start** stays
   off until they are resolved. I can see the `CREATE TABLE` for each table to be created.
6. While it runs, a notice shows "Migrating to Local 16 / app: table 3 of 12
   (public.orders), 1,204,331 rows" with **Cancel**, and I can keep working.
7. When it is done: "Migrated 12 tables, 4,021,551 rows to Local 16 / app", with
   **Details** (each table's action, rows, time and error). The object tree of an open
   target database refreshes.
8. If something fails, nothing in the target changes and the message names the table and
   Postgres's reason. With **Continue on error**, the failed tables are left as they were,
   the rest are copied, and Details lists the failures. Cancel changes nothing.
9. Tables of any size copy: rows stream from the source to the target in batches, with no
   file in between, so memory stays flat.

## Assumptions

1. **Where it runs:** the desktop app and the browser version alike. Nothing touches the
   user's disk; the backend connects to both databases, as it does for every query. The
   **Tools** menu exists only in the desktop app; the **Tables** heading item is in both.
2. **Permissions:** `read` and `export` on the source (rows leave that connection, as an
   export's do; with `read` alone a user could copy out what `export` forbids, see
   question 5); `write` on the target, plus `ddl` when the run creates or drops anything
   (structure on, or Drop and recreate). Settings mode has no IAM, so the desktop app allows
   all of them; the checks stay for TOML mode.
3. **Audit:** each run is recorded on both connections (`data.migrate`), with each table's
   action, row count and outcome, when it completes, fails or is cancelled.
4. **The source is only read:** one `REPEATABLE READ READ ONLY` transaction for the whole
   run, so every table is read from the same moment and the foreign keys between them hold,
   as `pg_dump` does. Shared locks (`ACCESS SHARE`) on the selected tables at the start,
   also as `pg_dump` takes them: readers and writers on the source carry on; only
   statements that need an exclusive lock on those tables (`ALTER TABLE`, `DROP`,
   `TRUNCATE`, `VACUUM FULL`) wait for the run.
5. **The target changes once:** one transaction for the whole run (decision 2).
6. **Values travel as text,** as Postgres prints and reads them, which is how `pg_dump`
   and `COPY` move them: the source session uses `pg_dump`'s settings (`DateStyle ISO`,
   `IntervalStyle postgres`, `extra_float_digits 3`, `bytea_output hex`, UTF-8), and the
   target converts each value to its column's type. Nothing is rounded or moved to another
   time zone. (`money` depends on each server's `lc_monetary`, as with `pg_dump`.)
7. **The target database exists.** Creating a database needs `admin` and can't run in a
   transaction; target schemas are created when missing.
8. **Server versions:** any pair pgconsole connects to, in either direction. A table that
   uses something the target's version lacks (a type, `NULLS NOT DISTINCT` on a server
   before 15) fails with Postgres's message. Tests use the installed 16 and 19 clusters,
   both ways.
9. **Existing target tables** are matched by schema (after mapping) and table name; their
   columns by exact name. A target column the source lacks gets its default; a source
   column the target lacks is a problem in Review.

## How other tools do it

- **Navicat Data Transfer** (Tools → Data Transfer; Navicat 16 manual, pp. 169–174):
  step 1 picks source and target connection, database and schema (same server or
  another), with a swap button; step 2 lists the objects, all unchecked, with "all objects
  during execution" or a custom selection, and per-table *Advanced* settings (target name,
  fields, row filter, rows per batch); step 3 is a summary, then Start shows progress,
  time and messages. Options include *Create tables* (off: append to existing tables),
  *Insert records*, *Drop target objects before create* (with *CASCADE*), *Create target
  database/schema if not exist*, *Include* indexes, foreign keys, uniques, checks,
  excludes, triggers, rules, owners, *Continue on error*, *Use transaction* / *Use single
  transaction*, *Lock source/target tables*, and *Convert object name to* lower/upper case.
  It also copies views, functions and other objects.
- **DBeaver** (Export Data → Database): each table maps to the target as *create*,
  *existing* (append), *recreate* (drop and create) or *skip*; a *Target DDL* tab shows
  the SQL. Primary and foreign keys are optional (*Migrate constraints*). Load options
  include *Truncate target table before load*, *Disable referential integrity checks*,
  *Use transactions* with *Do commit after row insert*, *Use multi-row value insert*,
  *Use bulk load*, *Open new connection*, and *Maximum threads*. It copies tables only,
  and runs in the background.
- **pgAdmin** has no direct copy. **Backup** runs `pg_dump` to a file (schema and table
  checkboxes, data/schema/sections options) and **Restore** loads it; **Schema Diff**
  compares two databases' structure (same major version only) and generates a script.
- **`pg_dump`**: "cannot dump from PostgreSQL servers newer than its own major version";
  its output "is not guaranteed" to load into an older major version; with `-n` or `-t`
  it "makes no attempt to dump any other database objects that the selected object(s)
  might depend upon".

Sources (read 2026-12-23): the Navicat 16 manual
(http://www.navicat.com/manual/pdf_manual/en/navicat_16/mac_manual/navicat_mac_en.pdf),
https://dbeaver.com/docs/dbeaver/Data-migration/,
https://www.pgadmin.org/docs/pgadmin4/latest/backup_dialog.html,
https://www.pgadmin.org/docs/pgadmin4/latest/schema_diff.html,
https://www.postgresql.org/docs/current/app-pgdump.html (PostgreSQL 19).

## Scope

**In:**
- A **Data Migration** dialog in three steps (source and target, tables and options,
  review), opened from **Tools → Data Migration…** (desktop app) and from the **Tables**
  heading's context menu.
- Tables with their structure: columns, types, defaults, identity, generated columns, `NOT
  NULL`, collations, `UNLOGGED`, check, primary key, unique and exclusion constraints,
  indexes, foreign keys, and table and column comments.
- What the selected tables need: the enum and domain types of the source schemas their
  columns use, and the sequences their columns own or name in a default, with their values.
- Their data, streamed from a source cursor into the target in batches.
- Four actions for tables that already exist; Continue on error; progress, Cancel and a
  completion notice with Details.
- Three RPCs, unit and database tests, a cross-version test, a scale test, and a smoke-test
  check in the packaged app.

**Out:**
- Views, materialized views, functions, procedures, triggers, rules, row-level security
  policies, sequences no selected table uses, other types, extensions, grants, owners,
  publications and large objects. Review counts them as not copied. `sql-files`' dump of a
  schema (`pg_dump`) carries all of them (question 1).
- Partitioned tables, their partitions, tables in an inheritance tree, and foreign tables:
  listed, but their checkboxes are off with the reason.
- Creating the target database; copying a schema onto itself.
- Navicat's per-table settings (target table name, column choice, row filter, batch size),
  name case conversion, saved profiles and schedules, data and structure synchronization.
- Disabling triggers or foreign key checks on the target (`session_replication_role`
  needs superuser), several tables at once over several connections, `ANALYZE` after the
  load (autovacuum does it).
- Database systems other than PostgreSQL.

## Design

### Structure: our own DDL from the catalog *(decision 1)*

The source's catalog is read in the run's snapshot and turned into DDL that runs on the
target. Postgres builds most of it: `format_type` for types, `pg_get_expr` for defaults,
generated columns and index predicates, `pg_get_constraintdef` for checks and exclusion
constraints, and `pg_get_indexdef(oid, 0, true)` for indexes. Foreign keys are built from
`pg_constraint`'s fields (columns, referenced table, `ON UPDATE`/`ON DELETE`, `MATCH`,
`DEFERRABLE`), so the referenced table can be mapped to its target schema.

**Schema names without rewriting SQL:** the source's pieces are read with `search_path`
set to the table's own schema, so names in that schema come out unqualified
(`nextval('orders_id_seq'::regclass)`, `ON orders USING btree`), and the DDL runs on the
target with `search_path` set to the target schema. A copy of `public` into `public_copy`
then points at `public_copy`'s sequences, types and tables. Names in other schemas stay
qualified. No SQL text is ever rewritten (the project's rule: the parser, never regex). An
expression that names its own schema explicitly (`public.f()`) keeps that name; Review
warns about each one found by parsing the expression.

**Order on the target,** inside the run's transaction, as `pg_dump` orders a restore:

1. `CREATE SCHEMA` for each target schema that doesn't exist.
2. The enum types (`CREATE TYPE … AS ENUM`) and domains (`CREATE DOMAIN`, with default,
   `NOT NULL` and checks) of the source schemas that the selected columns use. A type of
   that name already in the target is used as it is. A type from another schema or an
   extension must exist in the target; if not, Review stops with "public.orders.code uses
   type citext, from extension citext, which the target database doesn't have. Run CREATE
   EXTENSION citext there first."
3. The sequences the tables use: owned by a column (`serial`) or named in a default.
4. For each table: `CREATE TABLE` with its columns, defaults, identity (with its sequence
   options), generated columns, `NOT NULL`, collations that differ from the type's, and
   check constraints; then its comments; then its data (below); then its primary key,
   unique and exclusion constraints and other indexes. Indexes after the data, as
   `pg_dump` does, because building them once is faster than updating them per row. A
   check marked `NOT VALID` in the source is added after the data, still `NOT VALID`
   (added before, it would check every copied row).
5. After every table: the foreign keys. A foreign key is made when the table it references
   is copied in this run, or exists in the target under the mapped name; otherwise it is
   skipped and listed in Review and Details. A `NOT VALID` foreign key stays `NOT VALID`.
6. Sequence values: each copied sequence gets the source's `last_value` and `is_called`
   (`setval`). For a table that already existed, its sequences only move forward, never
   back. Structure only: sequences start at their start value, as `pg_dump --schema-only`
   leaves them.

**Why not `pg_dump --schema-only`** (bundled by `sql-files` on Windows, installed on Linux)
in v1: it refuses a source newer than itself (on Linux, Ubuntu 24.04's client is 16); its
output isn't guaranteed to load into an older target; every name in it carries the source
schema, so a copy to another schema name would mean rewriting SQL text, including function
bodies; and with a table selection (`-t`) it leaves out the types and sequences the tables
need. It would bring full fidelity for whole schemas copied under the same name, which
`sql-files`' Dump and Run already give. Question 1 asks whether you want it anyway.

### Data

- **Reading:** `SELECT "a", "b", … FROM ONLY "s"."t"` through a cursor of 1,000 rows,
  values as raw text (as export reads them), generated columns left out (the target
  computes them). `ONLY`, so a table's rows never include another table's.
- **Writing:** the import's batches and statement, reused: up to 1,000 rows or 1 MB of
  values, `INSERT INTO "s"."t" (…) SELECT u.c1::<type>, … FROM unnest($1::text[], …)`,
  with the target columns' types from the target's catalog, and `OVERRIDING SYSTEM VALUE`
  for a `GENERATED ALWAYS` identity column, so the ids are kept.
- **Read ahead:** the next source batch is fetched while the current one inserts, so the
  copy runs at the pace of the slower side. Memory holds at most two source batches and
  one insert batch.
- **A failed batch:** the message names the table, the batch's rows in read order, and
  Postgres's message and detail, which name the row for a duplicate key ("Key (id)=(5)
  already exists"), a `NOT NULL` or a check. Unlike the import, the rows aren't retried one
  by one: values come from typed columns, so failures are constraint failures that Postgres
  already explains, and a savepoint per batch would put a thousand subtransactions per
  million rows into one long transaction (over 64 open subtransactions slow other sessions
  on a busy server).
- **Order:** new tables load in any order, as their foreign keys come after the data.
  Existing tables keep their foreign keys during the load, so they load parents first, by
  the foreign keys among the selected tables; Replace deletes children first. Existing tables that reference each
  other in a cycle stop in Review ("choose Drop and recreate for one, or deselect one").

### Tables that already exist

| Action | Structure and data | Structure only | Data only |
|---|---|---|---|
| **Skip** (default, question 3) | left as they are | left | left |
| **Append** | rows added; structure kept | — | rows added |
| **Replace rows** | `DELETE` then rows added; structure kept | — | the same |
| **Drop and recreate** | `DROP TABLE` (no `CASCADE`), then created and filled as new | dropped, created empty | — |

- A table missing in the target is created (structure on), or skipped with "not in the
  target" (data only).
- `DELETE`, not `TRUNCATE`, as in the import: `TRUNCATE` refuses a table other tables
  reference. A foreign key from a table outside the run, with `ON DELETE CASCADE`, deletes
  its rows too; Review says so for each table it applies to.
- **Drop and recreate** without `CASCADE`: if a view or another table depends on it, the
  drop fails and Postgres's message names them.

### Transactions, errors and cancel *(decision 2)*

- **Target:** one transaction for the whole run, with a savepoint around each table (its
  creation, data and indexes) and each foreign key.
- **Without Continue on error:** the first error rolls back everything. The target is as
  it was, and the message names the table.
- **With Continue on error:** a failed table rolls back to its savepoint (a new table
  disappears; a replaced or dropped one comes back), is reported, and the run goes on;
  foreign keys to it are skipped; the rest commits.
- **Cancel:** the run stops before its next batch or statement and rolls back everything.
  A statement still running (a large index build) gets Postgres's cancel request; if it
  hasn't ended a second later, both connections are closed, as the import does.
- **Locks:** tables created in the run are invisible to others until it commits. Tables
  replaced or dropped stay locked until then: with Replace rows, updates and deletes of
  their old rows wait; with Drop and recreate, every read and write waits, for the whole
  run. Review says so.

### Same database, same server, two servers

- Two connections, one per side, opened for the run and closed after it, always: the same
  code whether the servers differ or not.
- **Same database:** a source schema can't map to itself; step 1 says "Choose another
  target schema" and suggests `<schema>_copy`.
- **Target schema missing:** created (`ddl`). **Present:** used.

### RPCs (`proto/query.proto`, QueryService)

- `ListMigrationTables(connection_id, schemas[])` → each table's schema, name, kind
  (table, partitioned, partition, inheritance, foreign) and estimated rows
  (`reltuples`). Called for the source (to choose) and for the target (to mark what exists).
  Read from `pg_class`, not `information_schema.tables`, which reports partitions and
  partitioned tables as plain tables.
- `PlanMigration(source_connection_id, target_connection_id, schema_map[], tables[],
  copy_structure, copy_data, continue_on_error)`, where each table carries its action →
  per table: action, `CREATE TABLE` text, problems and warnings; the types and sequences
  that come along; foreign keys made and skipped; the counts of objects not copied. It
  only reads, on both sides.
- `MigrateData(` the same request `)` streams progress about twice a second (the table, its
  rows, the total rows, each table's result as it finishes) and a final summary. It plans
  again before it starts, so the result matches the database as it is then.
- **Errors:** a permission error naming the connection, a problem from the plan, a
  failed table (above), a lost connection, or cancel.

### UI

- **Entry points:** **Tools → Data Migration…** in the desktop app's native menu (sent to
  the page as **Settings…** is); **Data Migration…** in the **Tables** heading's context
  menu, next to **Import into New Table…**, filling in the current database and schema.
  Shown when the user has `read` and `export` on the current connection.
- **Dialog**, one dialog in steps (as the import's):
  1. **Source and target:** for each side the same server and database pickers as the
     header (settings mode: server, then its databases; TOML mode: the connections);
     source schemas as checkboxes; the target schema for each, editable; **Swap**.
  2. **Tables and options:** a tree of schema → tables, with checkboxes (a schema's is
     mixed when some of its tables are chosen), **Select All**, **Deselect All**, a filter,
     estimated rows and a "new" or "exists" mark for each table, and for existing tables
     the action; below, Structure and Data checkboxes, the default action for existing
     tables, and Continue on error.
  3. **Review:** the plan as above. **Start** closes the dialog and starts the run.
- **Progress notice:** "Migrating to Local 16 / app: table 3 of 12 (public.orders),
  1,204,331 rows" with **Cancel**.
- **When it finishes:** "Migrated 12 tables, 4,021,551 rows to Local 16 / app" (or
  "Migrated 10 of 12 tables; 2 failed") with **Details**, a dialog listing each table's
  action, rows, time and error, and the skipped foreign keys. A failure's notice stays
  until dismissed. The target connection's schema queries are refreshed.
- **Built from** `src/components/ui/` (dialog, checkbox, select, input, table, toast).

## Tech Stack

No new dependency. postgres.js cursors and transactions, the import's batch code,
ConnectRPC streaming, `@libpg-query/parser` for the expression check, and Electron's menu.

## Commands

```
pnpm gen                                                   # after the .proto change
pnpm vitest run tests/migration-*.test.ts
pnpm test --run && pnpm build && npx tsc -b && pnpm test:api
# cross-version and scale: scratch clusters from the installed packages (16 and 19)
pnpm desktop:pack && xvfb-run -a node tests/desktop-smoke/smoke.mjs --exe release/linux-unpacked/pgconsole --out <dir> …
```

## Project Structure

```
server/lib/migration/catalog.ts   reads the source's tables, columns, constraints, indexes, sequences and types
server/lib/migration/ddl.ts       builds the target's DDL from them (pure)
server/lib/migration/plan.ts      actions, foreign keys made or skipped, objects not copied, problems
server/lib/migration/run.ts       the two transactions, the copy with read ahead, savepoints, cancel, progress
server/lib/import-file.ts         insertSql and inBatches exported for the run
server/services/query-service.ts  ListMigrationTables, PlanMigration, MigrateData
server/lib/audit.ts               auditMigration (data.migrate)
proto/query.proto                 the three RPCs and their messages
desktop/menu.ts, desktop/main.ts, desktop/preload.ts, src/lib/desktop.ts   Tools → Data Migration…
src/components/sql-editor/DataMigrationDialog.tsx   the dialog, the notices and Details
src/components/sql-editor/ObjectTree.tsx, ObjectSidebar.tsx   Data Migration… on the Tables heading
tests/migration-ddl.test.ts, migration-plan.test.ts, migration-run.test.ts
tests/desktop-smoke/smoke.mjs     + a migration in the packaged app
```

## Testing Strategy

- **DDL (unit):** catalog rows in, DDL out, for each column feature, constraint kind,
  index kind (expression, partial, `INCLUDE`, `DESC NULLS FIRST`), foreign key option,
  identity and sequence option, enum and domain; quoting of odd names (`"a""b"`, spaces,
  upper case).
- **Plan (unit and PGlite):** actions for new and existing tables in each mode, foreign
  keys made and skipped, parents-first order and cycles, missing types and columns, the
  explicit-schema warning, objects not copied, unsupported table kinds.
- **Run (real databases):**
  - same database (PGlite): the all-types sample table and a fixture schema (serial and
    identity columns, enums, domains, checks, keys, indexes, self-referencing and
    cross-schema foreign keys, comments) copied into a new schema;
  - two servers (scratch clusters 16 and 19, both directions);
  - fidelity: `pg_dump --schema-only` of the source and target schemas are the same apart
    from the schema name and the objects not copied, and every row's `::text` is equal
    (test-only use of the installed `pg_dump`);
  - each existing-table action; sequence values; a failure rolls everything back; Continue
    on error keeps the rest; cancel rolls back; an `INSERT` into a source table during the
    run completes; permissions on each side; each run audited on both connections.
- **Scale:** a 1,000,000-row table (ten columns of mixed types) between the two local
  clusters, timed, and a 2 GB table (200,000 rows of 10 KB text), measuring the backend's
  memory.
- **Smoke (packaged app, Linux and Windows in CI):** the smoke table's schema copied into a
  new schema of the same database; the rows match.

## Boundaries

- **Always:**
  - read the source in one read-only, repeatable-read transaction;
  - change the target in one transaction, a savepoint per table;
  - quote every identifier, and pass values only as parameters;
  - check permissions on both connections before anything runs, and audit both;
  - show in Review what won't be copied, and why.
- **Ask first:**
  - any dependency, or running `pg_dump` for the migration;
  - more object kinds (views, functions, triggers, partitioned tables);
  - per-table settings (target name, columns, row filters), parallel copies;
  - disabling triggers or foreign key checks on the target; creating databases.
- **Never:**
  - write to the source;
  - drop or empty a table the user didn't choose, or drop with `CASCADE`;
  - rewrite SQL text with string matching;
  - commit part of a run unless Continue on error is on;
  - hold a whole table in memory, or write the data to a file on the way.

## Success Criteria

1. **Selection:** schemas and tables are chosen with checkboxes, a schema's checkbox,
   Select All, Deselect All and a filter; only the chosen tables are copied.
2. **Fidelity:** a copy into a new schema or database has the same columns, types,
   defaults, identity, generated columns, `NOT NULL`, collations, checks, keys, exclusion
   constraints, indexes, foreign keys, comments, enums, domains and sequence values, and
   the same rows: the `pg_dump --schema-only` comparison and the `::text` row comparison
   pass.
3. **Another schema name:** copying `public` into `public_copy` in the same database leaves
   nothing in the copy that points at `public` (defaults, indexes, foreign keys), checked
   in the catalog.
4. **Across versions:** criterion 2 holds from 16 to 19 and from 19 to 16 (for a fixture
   that 16 can hold).
5. **Existing tables:** Skip, Append, Replace rows and Drop and recreate do what the table
   above says; appending to tables with foreign keys loads parents first; sequences of
   existing tables never move back.
6. **All or nothing:** a failure leaves the target as it was and names the table and
   Postgres's reason; Cancel ends the run within about a second, also during an index
   build, and commits nothing. With Continue on error the failed tables are as they were,
   the rest are copied, and Details lists the failures and skipped foreign keys.
7. **The source is undisturbed:** it only receives reads in a read-only transaction, and a
   write to a source table during the run completes without waiting.
8. **Scale:** 1,000,000 rows copy in under 30 seconds between the two local clusters, and
   the backend's memory grows by less than 200 MB, also for the 2 GB table.
9. **Review:** objects not copied, skipped foreign keys, cascading deletes and locks are
   listed before Start; problems that would stop the run keep Start off.
10. **Permissions and audit:** a missing permission on either side is refused before
    anything runs; every run is recorded on both connections with each table's action,
    rows and outcome.
11. **No regressions:** vitest, `pnpm build`, `pnpm test:api`, `tsc -b`, the strict check,
    touched-file lint and the smoke test on both systems pass, and the release workflow
    stays green.

## Decisions (2026-12-23)

1. **Tables and what they need, from our own DDL** (answer 1A): sequences, enums, domains,
   constraints, indexes, foreign keys and comments; any server versions; schema renames
   work; no `pg_dump`. Views, functions and triggers are counted as not copied.
2. **One transaction on the target for the whole run,** a savepoint per table (answer 2A);
   Continue on error keeps the tables that worked.
3. **Tables that already exist are skipped by default** (answer 3A), changeable per run and
   per table.
4. **Tools → Data Migration… and Data Migration… on the Tables heading** (answer 4A): a
   dialog in steps, then a progress notice, as the import.
5. **`read` and `export` on the source** (answer 5A).
6. **The desktop app and the browser version alike** (assumption 1); the Tools menu exists
   only in the desktop app.

## Open Questions

None.
