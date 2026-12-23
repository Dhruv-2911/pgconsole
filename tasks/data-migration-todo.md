# Tasks: data-migration

Plan: [data-migration-plan.md](data-migration-plan.md). Spec: [SPEC-data-migration.md](../SPEC-data-migration.md).
Status: **Approved 2026-12-23.**

## Commands used below

- **Focused vitest:** `pnpm vitest run --exclude '.claude/**' --exclude '**/node_modules/**' <files>`
- **Full vitest:** the same command without files.
- **The strict check:** `npx tsc --noEmit --strict --target es2022 --module esnext --moduleResolution bundler --types node --skipLibCheck <server files and tests>`
- **Lint:** `pnpm exec eslint <touched files>`
- **Scratch cluster:**
  - Postgres 16 from `/usr/lib/postgresql/16/bin`, in the scratchpad, on port 55440;
  - seeded with `tests/desktop-smoke/seed.sql` as `postgres`;
  - stopped after use.
- **Packaged app:** `pnpm desktop:pack`, then
  `env -u DBUS_SESSION_BUS_ADDRESS xvfb-run -a pnpm desktop:smoke --exe release/linux-unpacked/pgconsole --out <dir> --pg-port 55440`
  (or a check script in the scratchpad).
- **Browser version:** `pnpm build`, then `node dist/server.mjs --data-dir <tmp> --port <port>`,
  driven by a headless-Chrome script in the scratchpad.

---

## Task 1: Share the import's batch pieces

**Description:**
- `server/lib/import-file.ts` exports what the run reuses:
  - `insertSql` and its `Load` type;
  - `tableColumns` and its `CatalogColumn` type;
  - `inBatches`, which is already exported.
- Nothing else changes.
- `sql-files` needs the same exports for its `COPY` data. Whichever module lands first makes
  this commit, and the other only imports.

**Acceptance criteria:**
- [ ] The three functions and their types are exported, and the import's behaviour is unchanged
- [ ] New tests pin `insertSql`'s text for a plain insert, one with `OVERRIDING SYSTEM VALUE`, and an upsert
- [ ] New tests check `tableColumns` on PGlite for an identity column, a generated column and a key column
- [ ] The rest of `tests/import-file.test.ts` passes unchanged

**Verification:** focused vitest on `tests/import-file.test.ts`; `npx tsc -b`; the strict
check on `server/lib/import-file.ts tests/import-file.test.ts`; lint on both

**Dependencies:** none

**Files:** `server/lib/import-file.ts`, `tests/import-file.test.ts`

**Scope:** XS

---

## Task 2: Test databases, the fixture, and the catalog reader

**Description:**
- **`tests/migration-db.ts`** (test helper):
  - `startPglite()`: a PGlite instance on its own socket server, with `stop()`. Two of them
    make a source server and a target server, since one PGlite socket serves one client at
    a time.
  - `installedVersions()`: which of 16 and 19 have
    `/usr/lib/postgresql/<v>/bin/initdb`.
  - `startCluster(version)`:
    - `initdb -U postgres --auth=trust -E UTF8` in a temp folder;
    - `pg_ctl start` on a free port, on 127.0.0.1, with the socket in that folder;
    - `stop()` stops it and removes the folder.

    Suites use `describe.skipIf` for a version that isn't installed.
  - `withDb(port, database, fn)`.
  - `rowsOf(table)`: every row's `::text`, sorted with `COLLATE "C"`.
- **`tests/migration-fixture.sql`:** schemas `app` and `app_ref`, in a part 16 can hold.
  - **Columns:**
    - `serial` columns;
    - identity columns, `ALWAYS` and `BY DEFAULT`, with
      START/INCREMENT/MINVALUE/MAXVALUE/CACHE/CYCLE;
    - a sequence named in a default and shared by two tables;
    - a stored generated column;
    - defaults and `NOT NULL`;
    - a column collation other than the type's (`"C"`);
    - an `UNLOGGED` table.
  - **Constraints:**
    - checks, one of them `NOT VALID`;
    - a primary key;
    - unique constraints: one `NULLS NOT DISTINCT`, one with `INCLUDE`;
    - an exclusion constraint on a built-in range type (gist, no extension).
  - **Indexes:** expression, partial, `INCLUDE`, `DESC NULLS FIRST`, a non-default opclass.
  - **Foreign keys:**
    - self-referencing;
    - into `app_ref`;
    - `ON DELETE CASCADE`, `ON DELETE SET NULL`, `ON UPDATE CASCADE`;
    - `MATCH FULL`;
    - `DEFERRABLE INITIALLY DEFERRED`;
    - one `NOT VALID`.
  - **Types:** an enum, an array of it, a domain with a default, `NOT NULL` and a check,
    and a domain over the enum.
  - **Comments and names:** table and column comments; odd names (`"a""b"`, a space, upper
    case).
  - **Not copied:** a view, a materialized view, a function, a procedure, a trigger, a
    rule, a policy, an unused sequence, and a composite type.
  - **Unsupported table kinds:** a partitioned table with a partition, and an inheritance
    parent and child.
  - **Rows:** a few hundred per table, including NULLs, empty text, Unicode, a 30-digit
    `numeric`, `bytea`, `jsonb`, `interval` and `timestamptz` values.
  - **A 19-only part:** a virtual generated column, and a named NOT NULL constraint.
  - **A clusters-only part:** a foreign table (`file_fdw`), and a `citext` column (for
    Task 4).
- **`server/lib/migration/catalog.ts`:**
  - `listMigrationTables(sql, schemas)`, read from `pg_class`, not `information_schema`:
    - the schema and name;
    - the kind: table, partitioned, partition, inheritance or foreign;
    - estimated rows from `reltuples`, "unknown" for −1.
  - `readSourceCatalog(tx, { schemas, tables })`, inside the caller's transaction, each
    schema with `SET LOCAL search_path` set to it:
    - **The selected tables:** their persistence and comment.
    - **Columns:**
      - the type from `format_type`, or the type's OID and schema when it belongs to a
        copied schema (plan decision);
      - `NOT NULL`, with its constraint name on 18+;
      - the default (`pg_get_expr`);
      - identity, with its sequence's name and options;
      - the generated kind and expression;
      - the collation, when it differs from the type's;
      - the comment.
    - **Constraints:**
      - check, primary key, unique and exclusion from `pg_get_constraintdef(oid, true)`,
        with `convalidated`;
      - foreign keys as fields: columns, the referenced schema, table and columns, the
        update and delete actions, match, deferrable, validated; `confdelsetcols` on 15+;
        enforced on 18+.
    - **Other indexes:** `pg_get_indexdef(oid, 0, true)`.
    - **Sequences:**
      - the ones the tables own, or name in a default (found through `pg_depend` from
        `pg_attrdef`);
      - with `pg_sequence`'s options, and `last_value` and `is_called`.
    - **Enums and domains:** those of the source schemas that the columns use, through
      arrays and domain base types. Labels and comments come quoted by `quote_literal`.
    - **Counts of objects not copied** in the source schemas.
    - **The server version** (`server_version_num`). Version-dependent columns are read
      only where they exist.
  - `readTargetCatalog(tx, schemas)`: the schemas, tables (with `tableColumns`), types and
    sequences that exist.

**Acceptance criteria:**
- [ ] The fixture reads back as written on PGlite and on the 16 and 19 clusters: every column feature, constraint kind, index kind, foreign key option, identity and sequence option, enum, domain and comment, with odd names intact
- [ ] Names in the table's own schema come out unqualified (`nextval('orders_id_seq'::regclass)`, `ON orders USING btree`, the enum's name), and names in `app_ref` come out qualified
- [ ] Sequences: owned, named in a default, and shared are found, with their values; the unused one is only counted
- [ ] Kinds: partitioned, partition, inheritance (parent and child), and foreign (clusters); estimated rows after `ANALYZE`, "unknown" before
- [ ] The not-copied counts match the fixture
- [ ] On 19, the 19-only part reads: the virtual column, and the NOT NULL constraint's name
- [ ] The helper leaves no `postgres` process and no temp folder behind (checked in `afterAll`)

**Verification:** focused vitest on `tests/migration-catalog.test.ts` (16 and 19 must not be
skipped on this machine); `npx tsc -b`; the strict check on
`server/lib/migration/catalog.ts tests/migration-db.ts tests/migration-catalog.test.ts`; lint

**Dependencies:** Task 1

**Files:** `tests/migration-db.ts`, `tests/migration-fixture.sql`,
`server/lib/migration/catalog.ts`, `tests/migration-catalog.test.ts`

**Scope:** L

---

## Task 3: The DDL builder, with round trips on real catalogs

**Description:** `server/lib/migration/ddl.ts` is pure. Its inputs are the source catalog,
the schema map and the target's version. It builds, in the spec's order:
1. `CREATE SCHEMA` for target schemas that don't exist.
2. Enums (`CREATE TYPE … AS ENUM (…)`) and domains (`CREATE DOMAIN … AS … [COLLATE]
   [DEFAULT …] [NOT NULL] [CHECK …]`), ordered so that a domain over an enum comes after it.
3. `CREATE SEQUENCE … AS … INCREMENT … MINVALUE … MAXVALUE … START … CACHE … [NO] CYCLE`.
4. For each table:
   - `CREATE [UNLOGGED] TABLE "target"."t" (…)`. Each column has:
     - its type (Postgres's text, or the mapped schema and name);
     - `COLLATE`;
     - `DEFAULT`;
     - `GENERATED {ALWAYS|BY DEFAULT} AS IDENTITY (SEQUENCE NAME … options)`, or
       `GENERATED ALWAYS AS (…) STORED|VIRTUAL`;
     - `NOT NULL`, named on an 18+ target when the source's name isn't the default one.

     The valid checks go in the statement too.
   - Then `ALTER SEQUENCE … OWNED BY` and the comments.
   - The post-data list: primary key, unique and exclusion constraints, `NOT VALID`
     checks, and other indexes.
5. Foreign keys from their fields, with the referenced schema mapped.
6. `setval` as SQL with parameters.

Every identifier is quoted by one `quoteIdent`. Postgres's pieces go in as they came.
Nothing is parsed or rewritten.

**Tests (`tests/migration-ddl.test.ts`):**
- **Unit:** catalog objects in, DDL out:
  - every feature in the spec's list;
  - quoting of `"a""b"`, spaces and upper case;
  - the NOT NULL naming rule by target version;
  - type order.
- **Round trips, structure only:** a test loop runs the statements in order, with
  `SET LOCAL search_path` set to the target schema:
  - **PGlite:** `app` → `app_copy` in the same database.
  - **Each cluster:** `app` → `app_copy` in the same database, and `app` → `app` in another
    database.
  - **Across versions:** 16 → 19 and 19 → 16 for the part 16 can hold; the 19-only part
    on 19 → 16 fails with Postgres's message.

  In every case, `readSourceCatalog` of the copy equals the original apart from the schema
  name.
- **`pg_dump` comparison:** for same-name copies, the installed `pg_dump` 19 with
  `--schema-only --no-owner --no-privileges -n app` gives the same output on both sides
  (16 → 16, 19 → 19, 16 → 19).

**Acceptance criteria:**
- [ ] Unit tests cover:
  - each column feature, constraint kind and index kind (expression, partial, `INCLUDE`, `DESC NULLS FIRST`, opclass);
  - each foreign key option, identity and sequence option;
  - enums and domains, comments, and odd names.
- [ ] The round trips are equal on PGlite, 16 and 19, and from 16 to 19 and 19 to 16
- [ ] Same-name copies give identical `pg_dump --schema-only` output
- [ ] **Criterion 3, structure:** nothing in `app_copy` (columns, defaults, constraints, indexes) depends on an object in `app`. Checked with `pg_depend`, and with `pg_constraint.confrelid` for foreign keys.
- [ ] `ddl.ts` imports neither postgres.js nor the parser

**Verification:** focused vitest on `tests/migration-ddl.test.ts`; `npx tsc -b`; the strict
check on `server/lib/migration/*.ts tests/migration-*.ts`; lint

**Dependencies:** Task 2

**Files:** `server/lib/migration/ddl.ts`, `tests/migration-ddl.test.ts`,
`tests/migration-db.ts` (a `pg_dump` helper)

**Scope:** L

---

## Checkpoint A: Structure
- [ ] All Checkpoint A items in `plan.md`

---

## Task 4: The plan

**Description:** `server/lib/migration/plan.ts`:
`planMigration(sourceCatalog, targetCatalog, request, { sameDatabase, targetPermissions })`.
- **Each table:**
  - the action: create, append, replace, recreate or skip ("not in the target" in Data only
    mode), following the spec's table;
  - the target schema;
  - the `CREATE TABLE` text;
  - its problems and warnings.
- **Problems that stop the run:**
  - a source schema mapped to itself in the same database (with the `<schema>_copy`
    suggestion);
  - a selected table of an unsupported kind;
  - a type from another schema, or from an extension, that the target lacks, with "Run
    CREATE EXTENSION citext there first";
  - a sequence from another schema that the target lacks (open question 6);
  - a source column that an existing target table lacks;
  - existing tables in a foreign-key cycle;
  - a missing target `write` or `ddl`.
- **Warnings:**
  - **Expressions that name a copied source schema:** defaults, generated expressions,
    checks, index definitions and domain checks, each parsed with `parseSql`. The AST is
    walked for qualified function, type, operator and relation names. No regex.
  - **Sequences in defaults from another copied schema**, from `pg_depend` (open
    question 5).
  - **Cascading deletes:** `ON DELETE CASCADE` foreign keys from tables outside the run
    into a Replace rows table.
  - **Locks:** those that Replace rows and Drop and recreate hold until the commit.
  - **A self-referencing existing table** (open question 4).
  - **A column generated only in the target** (open question 10).
- **What comes with the tables:** the types and sequences, the foreign keys made and
  skipped (with the reason), and the counts of objects not copied.
- **Order:**
  - new and recreated tables first, with recreated children before their parents
    (because of `DROP` without `CASCADE`);
  - existing tables parents first, by the foreign keys among the selected tables;
  - Replace rows deletes children first;
  - FK-linked existing tables form one group (open question 3).
- **`needsDdl`:** true when Structure is on or any table is Drop and recreate.
- `catalog.ts` also reads from the target the foreign keys from tables outside the run into
  the selected tables.

**Acceptance criteria:**
- [ ] Actions match the spec's table for new and existing tables in all three modes (both, structure only, data only), including the actions a mode doesn't offer
- [ ] Foreign keys: made when the referenced table is copied, or exists under the mapped name; otherwise skipped with the reason
- [ ] Order: parents first for loads, children first for deletes and drops; a cycle among existing tables stops; a self-reference only warns
- [ ] Problems for:
  - a missing `citext` (cluster), with the hint;
  - a missing column;
  - a schema mapped onto itself;
  - an unsupported kind;
  - a missing target permission.
- [ ] `public.f()` in a default and an index expression naming the source schema are warned about, found by the parser
- [ ] The not-copied counts, cascading deletes and locks are listed

**Verification:** focused vitest on `tests/migration-plan.test.ts`; `npx tsc -b`; the strict
check; lint

**Dependencies:** Tasks 2, 3

**Files:** `server/lib/migration/plan.ts`, `server/lib/migration/catalog.ts`,
`tests/migration-plan.test.ts`

**Scope:** L

---

## Task 5: The run for new tables

**Description:** `server/lib/migration/run.ts`:
`migrate({ source, target, appUser, request, signal, progress, onProgress, batchLimits })`.
- **Connections:** two clients, one per side, always closed.
- **The source:**
  - `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY`;
  - `SET LOCAL DateStyle = ISO, IntervalStyle = postgres, extra_float_digits = 3,
    bytea_output = hex`, and the timeouts of open question 7;
  - `LOCK TABLE ONLY … IN ACCESS SHARE MODE` on the selected tables, before the first
    query that takes the snapshot.
- **The target:** one transaction, with `DateStyle` and `IntervalStyle` set as on the
  source (open question 8).
- **Before anything changes:**
  - the same-database check (database, address, port, postmaster start time);
  - the plan again, from the catalogs read in both transactions;
  - a problem stops the run here.
- **Then, in the spec's order:**
  1. schemas, types and sequences;
  2. each table in a savepoint: `SET LOCAL search_path` to its target schema,
     `CREATE TABLE`, `OWNED BY`, comments, data, then the post-data constraints and
     indexes;
  3. each foreign key in a savepoint;
  4. `setval` of each sequence (when copying data).
- **Data:**
  - `SELECT "a", … FROM ONLY "s"."t"`, without generated columns, through
    `.raw().cursor(1000)`;
  - a small `readAhead(iterator)` that asks for the next batch before the current one
    inserts;
  - then the import's `inBatches` and `insertSql`, with the target's column types from
    `tableColumns`, and `OVERRIDING SYSTEM VALUE` for an `ALWAYS` identity.
- **Progress:**
  - the table (n of N), its rows and the total rows, at most twice a second;
  - each table's result (action, rows, time in ms, error) when it finishes;
  - a summary at the end.

**Tests (`tests/migration-run.test.ts`):**
- **Two PGlite servers:**
  - the all-types table (built as `exp_sample` in the import tests) and the fixture, copied
    with structure and data;
  - Structure only: tables empty, sequences at their start values.
- **Clusters:**
  - the fixture into `app_copy` in the same database (16 and 19);
  - from 16 to 19 and from 19 to 16;
  - a same-name copy into another database.
- **Unit:** `readAhead` with a fake iterator: the next batch is asked for before the
  consumer finishes the current one, and never more than one is pending.

**Acceptance criteria:**
- [ ] Every copied table's `::text` rows are equal to the source's, for every pairing
- [ ] `ALWAYS` identity ids are kept; generated columns are computed by the target
- [ ] Sequences have the source's `last_value` and `is_called`; with Structure only, their start values
- [ ] **Criterion 3 with data:** the renamed copy depends only on itself, `app_ref` and `pg_catalog`. Same-name copies have identical `pg_dump --schema-only` output.
- [ ] Progress comes at most twice a second, with table n of N and the totals

**Verification:** focused vitest on `tests/migration-run.test.ts`; `npx tsc -b`; the strict
check; lint

**Dependencies:** Tasks 1, 3, 4

**Files:** `server/lib/migration/run.ts`, `tests/migration-run.test.ts`,
`tests/migration-db.ts`

**Scope:** L

---

## Checkpoint B: First copies
- [ ] All Checkpoint B items in `plan.md`

---

## Task 6: The run for existing tables, errors, Continue on error and cancel

**Description:** `run.ts` (and `plan.ts` where the order needs it):
- **Existing tables:**
  - Skip, Append, Replace rows (`DELETE`, children first), and Drop and recreate
    (`DROP TABLE` without `CASCADE`, children first, then created and filled as new);
  - their sequences only move forward: `setval` to the greater of the target's and the
    source's value.
- **Without Continue on error:** the first error rolls back everything. The message names:
  - the table;
  - the batch's rows in read order ("rows 5,001–6,000");
  - Postgres's message and detail.
- **With Continue on error:**
  - a failed table (or FK-linked group) rolls back to its savepoint: a new table
    disappears, and a replaced or dropped table comes back;
  - foreign keys to it are skipped;
  - the rest commits;
  - the result lists the failures and the skipped foreign keys.
- **Cancel:**
  - checked before each batch and each statement;
  - a running target statement gets `.cancel()`;
  - after a second, both clients are ended;
  - nothing commits.
- **A lost connection** on either side fails the run with its message.

**Tests:**
- **PGlite pairs:** each action in each mode; failures; Continue on error; cancel between
  batches.
- **Clusters:**
  - cancel during a long `CREATE INDEX` (a large table built in the test);
  - an `INSERT` into a source table during a run completes without waiting;
  - a Replace rows table referenced by an outside table with `ON DELETE CASCADE`;
  - Drop and recreate of a table a view depends on.

**Acceptance criteria:**
- [ ] Each action in each mode does what the spec's table says
- [ ] Appending to tables with foreign keys loads parents first; Replace rows deletes children first; recreated children are dropped first
- [ ] Sequences of existing tables never move back (Replace rows with fewer rows; Append into a table that is ahead)
- [ ] A failure leaves the target as it was (catalog and rows compared before and after), and names the table and Postgres's reason
- [ ] Continue on error: the failed tables are as they were, the rest are copied, and the foreign keys to the failed tables are skipped and listed
- [ ] Cancel, between batches and during an index build, ends the run within about a second. Nothing is committed and both connections are closed.
- [ ] A write to a source table completes while the run holds its locks
- [ ] Drop and recreate of a table a view depends on fails with Postgres's message naming the view

**Verification:** focused vitest on `tests/migration-run.test.ts`; `npx tsc -b`; the strict
check; lint

**Dependencies:** Task 5

**Files:** `server/lib/migration/run.ts`, `server/lib/migration/plan.ts`,
`tests/migration-run.test.ts`

**Scope:** L

---

## Task 7: Scale test

**Description:** `tests/migration.scale.test.ts` runs only with `PGCONSOLE_SCALE_TEST=1`,
as the import's scale test does. It starts the 16 and 19 clusters with the helper.
- **Speed:** 1,000,000 rows with ten columns (`int`, `bigint`, `numeric`, `text`,
  `timestamptz`, `date`, `boolean`, `jsonb`, `uuid`, `float8`), made in the source with
  `generate_series`, with a primary key and one index, copied 16 → 19. It is timed, and
  this process's memory growth is measured.
- **Memory:** 200,000 rows of 10 KB text (2 GB of values), copied 16 → 19, with the same
  memory check.
- The server makes the rows, so the memory measured is the run's.

**Acceptance criteria:**
- [ ] 1,000,000 rows copy in under 30 s
- [ ] Memory grows by under 200 MB, for both tables
- [ ] The numbers are recorded here; if a limit is exceeded, the cause is found before Task 8

**Verification:** `PGCONSOLE_SCALE_TEST=1 pnpm vitest run --exclude '.claude/**' --exclude '**/node_modules/**' tests/migration.scale.test.ts`

**Dependencies:** Task 6

**Files:** `tests/migration.scale.test.ts`

**Scope:** S

---

## Checkpoint C: Engine
- [ ] All Checkpoint C items in `plan.md`

---

## Task 8: The RPCs, permissions and the audit

**Description:**
- **`proto/query.proto`**, then `pnpm gen`:
  - `ListMigrationTables` (unary);
  - `PlanMigration` (unary);
  - `MigrateData` (server streaming).

  They share a `MigrationRequest`: the source and target connection ids, the schema map,
  the tables (each with its action for an existing table), `copy_structure`, `copy_data`
  and `continue_on_error`. The plan has its own messages; `MigrateData` streams progress,
  each table's result, and a summary.
- **`server/lib/audit.ts`:** a `DataMigrateEvent` (`data.migrate`) with:
  - the connection and database;
  - the role (source or target), and the other side's connection and database;
  - the tables (schema.table, action, rows, outcome, error);
  - `row_count`, outcome, success and error.

  `auditMigration` emits one event per connection.
- **`server/services/query-service.ts`:**
  - `ListMigrationTables`: `requireAnyPermission`, as `GetTables`.
  - `PlanMigration`:
    - refused without `read` and `export` on the source;
    - a missing `write`, or `ddl` when `needsDdl`, on the target becomes a plan problem;
    - it reads the source, then the target, one after the other.
  - `MigrateData`:
    - both sides' permissions checked before anything runs;
    - `migrate` run with `context.signal`;
    - progress streamed with the import's wake/settled loop;
    - errors mapped: cancel → `Canceled`, a plan problem → `FailedPrecondition`,
      permissions → `PermissionDenied`, the rest → `Unknown` with the message;
    - each completed, failed or cancelled run audited on both connections.
  - `toAuditLogEntry` shows `data.migrate`.
  - In demo mode, all three are refused (open question 9).

**Tests (`tests/migration-rpc.test.ts`):** through the handlers, with two PGlite servers as
two TOML connections:
- the three RPCs;
- IAM, one case per permission: no `read` or no `export` on the source, no `write` on the
  target, and no `ddl` with Structure on or Drop and recreate. Each is refused before the
  target changes (its catalog compared);
- settings mode allows everything;
- the audit on both connections.

**Acceptance criteria:**
- [ ] `ListMigrationTables` gives the kinds and estimates; `PlanMigration` gives the plan; `MigrateData` streams progress, table results and a summary
- [ ] Every missing permission is refused (or, in `PlanMigration`, reported as a problem) before anything changes
- [ ] Completed, failed and cancelled runs each leave one `data.migrate` event on the source and one on the target, with each table's action, rows and outcome

**Verification:** `pnpm gen`; focused vitest on `tests/migration-rpc.test.ts`; `pnpm build`;
`pnpm test:api`; `npx tsc -b`; the strict check; lint

**Dependencies:** Task 6

**Files:** `proto/query.proto`, `server/lib/audit.ts`, `server/services/query-service.ts`,
`tests/migration-rpc.test.ts`

**Scope:** L

---

## Task 9: The dialog's first two steps, from the Tables heading

**Description:**
- **`src/lib/migration.ts`** (pure, tested in `tests/migration-ui.test.ts`):
  - **The table selection:**
    - a schema's checkbox is checked, mixed or unchecked;
    - Select All, Deselect All, and the filter;
    - unsupported kinds are disabled, with the reason;
    - nothing is selected at first.
  - **The target schema:**
    - the same name by default;
    - in the same database, "Choose another target schema" with `<schema>_copy` suggested.
  - **Swap.**
  - **The actions each mode offers** (the spec's table).
  - **The texts of the progress and completion notices.**
- **`src/hooks/useQuery.ts`:** `useMigrationTables`, `usePlanMigration` and `migrateData`
  (streaming, with a signal).
- **`DataMigrationDialog.tsx`**, steps 1 and 2:
  - **Pickers** as in the header:
    - settings mode: the server, then its databases (`useServerDatabases`);
    - TOML mode: the connections;
    - sources listed with `read` and `export`, targets with `write`.
  - **Schemas:** the source schemas as checkboxes (`useSchemas`), each with an editable
    target schema; **Swap**.
  - **The tables:**
    - a tree of schema → tables, with checkboxes and estimated rows;
    - a "new" or "exists" mark, from the target's `ListMigrationTables`;
    - an action select for each existing table.
  - **Options:** Structure, Data, the default action for existing tables, and Continue on
    error.
- **`ObjectTree.tsx`:** the Tables heading's menu gets **Data Migration…** (an `onMigrate`
  prop) next to Import into New Table…. The menu shows when either item is available.
- **`ObjectSidebar.tsx`:**
  - passes `onMigrate` when the user has `read` and `export` on the connection, in the
    browser and the desktop app;
  - the dialog opens with this database and schema as the source.

**Acceptance criteria:**
- [ ] Unit tests for the helpers
- [ ] Browser version (headless Chrome, settings mode, scratch cluster):
  - right-click Tables → Data Migration… opens with the database and `public` filled in;
  - the same database as the target suggests `public_copy`;
  - Swap exchanges the sides;
  - nothing is selected at first; the schema's checkbox selects all its tables and shows mixed after one is cleared;
  - Select All, Deselect All and the filter work;
  - the partitioned table is disabled, with its reason;
  - existing tables show their action.
- [ ] TOML mode with IAM: no Data Migration… without `export`
- [ ] Every control has an accessible name

**Verification:** focused vitest on `tests/migration-ui.test.ts`; `pnpm build`; `npx tsc -b`;
lint; the headless-Chrome script

**Dependencies:** Task 8

**Files:** `src/lib/migration.ts`, `tests/migration-ui.test.ts`, `src/hooks/useQuery.ts`,
`src/components/sql-editor/DataMigrationDialog.tsx`,
`src/components/sql-editor/ObjectTree.tsx`, `src/components/sql-editor/ObjectSidebar.tsx`

**Scope:** L (six files; the helpers and the menu changes are small)

---

## Checkpoint D: RPCs and selection
- [ ] All Checkpoint D items in `plan.md`

---

## Task 10: Review, Start, the notices and Details

**Description:**
- **Step 3, Review**, showing `PlanMigration`'s answer:
  - the tables by action;
  - the types and sequences that come with them;
  - the foreign keys made and skipped;
  - the objects not copied;
  - cascading deletes, locks and warnings;
  - each new table's `CREATE TABLE` in a block that expands;
  - the problems. **Start** stays off while there are any.
- **Start and the notice:** **Start** closes the dialog and shows one toast, updated in
  place:
  - while it runs: "Migrating to <server> / <database>: table 3 of 12 (public.orders),
    1,204,331 rows", with **Cancel**;
  - then "Migrated 12 tables, 4,021,551 rows to …", or "Migrated 10 of 12 tables; 2
    failed", with **Details**;
  - an error stays until it is dismissed, and the next dialog takes it, as the import does;
  - Cancel ends with "cancelled; nothing was changed".
- **Details:** a dialog listing each table's action, rows, time and error, and the skipped
  foreign keys.
- **Afterwards:** `invalidateSchemaQueries` for the target connection.

**Acceptance criteria:**
- [ ] UI check, in the browser version and the packaged app, against the scratch cluster. Copying `public` to `public_copy` in the same database:
  - Review lists what is created, the sequences, the foreign keys and the not-copied counts, and shows `CREATE TABLE`;
  - Start shows the progress notice, then the completion notice;
  - Details lists every table;
  - the tree lists the new schema's tables.
- [ ] A source column missing from an existing target table keeps Start off and shows the problem
- [ ] A failing run (Append with a duplicate key):
  - names the table and Postgres's reason;
  - the notice stays until dismissed;
  - the target is unchanged.
- [ ] With Continue on error, Details lists the failed table
- [ ] Cancel on a large table: "nothing was changed"
- [ ] Screenshots of the three steps, the notices and Details are in the scratchpad

**Verification:** `pnpm build`; `npx tsc -b`; lint; the headless-Chrome script and a
packaged-app check script

**Dependencies:** Task 9

**Files:** `src/components/sql-editor/DataMigrationDialog.tsx`, `src/hooks/useQuery.ts`,
`src/lib/migration.ts`

**Scope:** M

---

## Task 11: Tools → Data Migration… in the desktop app

**Description:**
- `desktop/menu.ts`: a **Tools** menu between View and Help, with **Data Migration…**
  (`MenuActions.openDataMigration`).
- `desktop/main.ts`: sends `pgconsole:open-data-migration` to the page.
- `desktop/preload.ts`, `src/lib/desktop.ts`: `onOpenDataMigration(callback)`, with no IPC
  event reaching the page.
- `src/App.tsx`: the dialog is mounted at the app level. The event opens it over any page,
  with the open database (if any) as the source (open question 11).
- `tests/desktop-menu.test.ts`: the menus are File, Edit, View, Tools and Help, and Tools →
  Data Migration… calls the action.

**Acceptance criteria:**
- [x] The unit tests above
- [x] Packaged app: Tools → Data Migration… opens the dialog from the editor and from Settings, without a reload
- [x] The preload exposes only the new function besides the existing ones
- [x] The browser version has no Tools menu, and still has the item on the Tables heading

**Verification:** focused vitest on `tests/desktop-menu.test.ts`; `npx tsc -b` (covers
`desktop/`); lint; `pnpm desktop:pack` and a check under `xvfb-run`

**Dependencies:** Task 10

**Files:** `desktop/menu.ts`, `desktop/main.ts`, `desktop/preload.ts`, `src/lib/desktop.ts`,
`src/App.tsx`, `tests/desktop-menu.test.ts`

**Scope:** M (small changes in six files)

**Done.** As built, the item uses the menu-command channel sql-files added, so the preload gains
no function:
- `MenuCommand` gains `data-migration`; Tools → Data Migration… sends it;
- `App.tsx` listens with `onMenuCommand` and mounts `DataMigrationDialog` over any page, with
  the editor's open database and schema as the source.

Packaged check (`check-migration.mjs`, 6/6):
- the Tables heading: public → public_copy, Select All, Review, Start, "Migrated 5 tables,
  15 rows to Alpha / pgc_smoke"; all 5 tables equal, and `orders → customers` is a foreign key
  inside `public_copy`;
- Tools → Data Migration… opens from the editor (source pgc_smoke) and from Settings, with no
  reload;
- Alpha pgc_smoke → Beta beta_hr `smoke`: 5 tables equal.

The browser version has no menu, and the Tables heading item is unchanged.

---

## Checkpoint E: UI
- [ ] All Checkpoint E items in `plan.md`

---

## Task 12: Smoke check, docs, dry runs

**Description:**
- **`tests/desktop-smoke/smoke.mjs`**, after the import checks:
  1. **Data Migration…** on the Tables heading: `public` → `public_copy` in `pgc_smoke`,
     with Select All.
  2. Review shows the plan. **Start**. The notice says "Migrated N tables, M rows to …".
  3. `compareTables` passes for `customers`, `orders`, `export_check` and `import_copy`.
  4. A query finds the foreign key `orders` → `customers` inside `public_copy`.
  5. **Tools → Data Migration…** opens the dialog.

  No change to `seed.sql` or `release.yml`: `pgc_user` owns `pgc_smoke`, so it can create
  the schema. The run stays under the 8-minute limit.
- **`.claude/CLAUDE.md`:**
  - the permission table: `export` on the source; `write` and `ddl` on the target;
  - Currently Gated Operations: the three RPCs, the Tables heading item and the Tools menu;
  - the QueryService list;
  - the Audit Log section (`auditMigration`);
  - the Desktop App section;
  - Key Files (`server/lib/migration/`).
- **`docs/`:**
  - `docs/features/sql-editor.mdx`: a Data Migration section;
  - `docs/features/audit-log.mdx`: `data.migrate`;
  - `docs/features/database-access-control.mdx`: the permissions on each side.
- **`CAPABILITY-MAP.md`:** the module's row.
- **Push,** and run dry runs until both systems are green.

**Acceptance criteria:**
- [x] Smoke passes locally against the scratch PG16 cluster
- [x] Smoke passes in CI on Windows (PG 17) and Linux (PG 16)
- [x] The 11 spec success criteria are checked, with evidence listed here
- [x] Docs and the map updated

**Verification:** the local smoke run; a green dry run of `release.yml` on both systems
(job logs through `gh api`)

**Dependencies:** Tasks 1–11

**Files:** `tests/desktop-smoke/smoke.mjs`, `.claude/CLAUDE.md`,
`docs/features/sql-editor.mdx`, `docs/features/audit-log.mdx`,
`docs/features/database-access-control.mdx`, `CAPABILITY-MAP.md`

**Scope:** M

**Done (e6e9b89):**
- **Smoke:** 30/30 locally. Dry run 51315808355: Linux 31/31 ("Migrated 7 tables, 21 rows";
  the foreign key `orders > customers` inside `public_copy`) and Windows 30/30 ("Migrated 5
  tables, 15 rows"). `compareTables` passes for customers, orders, export_check and
  import_copy.
- **Packaged check:** 6/6, including Alpha → Beta.
- **Docs:** CLAUDE.md, the audit log, access control, the SQL editor page and the map.

---

## Checkpoint F: Complete
- [ ] All Checkpoint F items in `plan.md` (the human review is yours)
