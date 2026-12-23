import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { readSourceCatalog, readTargetCatalog } from '../server/lib/migration/catalog'
import { existingActions, planMigration, targetLookups, type ExistingAction, type MigrationPlan, type MigrationRequest } from '../server/lib/migration/plan'
import { createDatabase, loadFixture, MAJORS, startCluster, startPglite, withDb, type ScratchCluster, type TestServer } from './migration-db'

interface PlanCall extends Partial<Omit<MigrationRequest, 'tables'>> {
  tables: (string | [string, ExistingAction])[] // app's tables, or [schema.table or table, action]
}

async function plan(source: TestServer, target: TestServer, call: PlanCall, options: { sameDatabase?: boolean; permissions?: string[]; database?: string } = {}): Promise<MigrationPlan> {
  const request: MigrationRequest = {
    schemaMap: [{ source: 'app', target: 'app' }],
    copyStructure: true,
    copyData: true,
    continueOnError: false,
    ...call,
    tables: call.tables.map((t) => {
      const [name, action] = typeof t === 'string' ? [t, 'skip' as const] : t
      const [schema, table] = name.includes('.') ? name.split('.') : ['app', name]
      return { schema, name: table, action }
    }),
  }
  const database = options.database ?? 'postgres'
  const sourceCatalog = await withDb(source, database, (sql) => sql.begin('isolation level repeatable read read only', (tx) =>
    readSourceCatalog(tx, { schemas: request.schemaMap.map((m) => m.source), tables: request.tables })))
  const targetCatalog = await withDb(target, database, (sql) => sql.begin((tx) => readTargetCatalog(tx, targetLookups(sourceCatalog, request))))
  return planMigration(sourceCatalog, targetCatalog, request, {
    sameDatabase: options.sameDatabase ?? false,
    ...(options.permissions && { targetPermissions: new Set(options.permissions) }),
  })
}

const actions = (p: MigrationPlan) => Object.fromEntries(p.tables.map((t) => [t.name, t.action]))
const operations = (p: MigrationPlan) => p.units.map((unit) => unit.operations.map((op) =>
  op.kind === 'load' ? `load ${p.tables[op.table].name}` : op.statement.sql.split(' (')[0].split('\n')[0]))

describe('existingActions', () => {
  it('offers the actions of the spec’s table for each mode', () => {
    expect(existingActions(true, true)).toEqual(['skip', 'append', 'replace', 'recreate'])
    expect(existingActions(true, false)).toEqual(['skip', 'recreate'])
    expect(existingActions(false, true)).toEqual(['skip', 'append', 'replace'])
  })
})

describe('the plan, between two PGlite servers', () => {
  let source: TestServer
  let target: TestServer

  beforeAll(async () => {
    [source, target] = await Promise.all([startPglite(), startPglite()])
    await loadFixture(source, 'postgres', ['base'])
    // Expressions that name a schema: public.lower shadows pg_catalog.lower, so Postgres
    // prints it qualified; app_ref.code() is in another schema.
    await withDb(source, 'postgres', (sql) => sql.unsafe(`
      CREATE FUNCTION public.lower(text) RETURNS text LANGUAGE sql IMMUTABLE AS 'SELECT $1';
      CREATE FUNCTION app_ref.code() RETURNS text LANGUAGE sql IMMUTABLE AS $$SELECT 'X'$$;
      CREATE TABLE public.coded (id int, code text DEFAULT public.lower('X'), CHECK (code <> app_ref.code()));
      CREATE INDEX coded_lower ON public.coded (public.lower(code));
      CREATE INDEX coded_plain ON public.coded (upper(code));
    `))
  }, 60_000)

  afterAll(async () => {
    await Promise.all([source?.stop(), target?.stop()])
  })

  beforeEach(async () => {
    await withDb(target, 'postgres', (sql) => sql.unsafe(`
      DROP SCHEMA IF EXISTS app CASCADE; DROP SCHEMA IF EXISTS app_ref CASCADE;
      CREATE SCHEMA app_ref; CREATE TABLE app_ref.countries (code char(2) PRIMARY KEY, name text);
    `))
  })

  const existing = (ddl: string) => withDb(target, 'postgres', (sql) => sql.unsafe(`CREATE SCHEMA app; ${ddl}`))

  it('creates new tables, with the schema, types and sequences they need, when Structure is on', async () => {
    const p = await plan(source, target, { tables: ['customers', 'orders', 'shipments'] })
    expect(p.problems).toEqual([])
    expect(actions(p)).toEqual({ customers: 'create', orders: 'create', shipments: 'create' })
    expect(p.schemas).toEqual(['app'])
    expect(p.types).toEqual(['app.mood', 'app.cheerful', 'app.positive_int'])
    expect(p.sequences).toEqual(['app.customers_id_seq', 'app.shared_seq', 'app.shipments_id_seq'])
    expect(p.prelude.map((s) => s.sql.split(' AS ')[0])).toEqual([
      'CREATE SCHEMA "app"', 'CREATE TYPE "app"."mood"', 'CREATE DOMAIN "app"."cheerful"', 'CREATE DOMAIN "app"."positive_int"',
      'CREATE SEQUENCE "app"."customers_id_seq"', 'CREATE SEQUENCE "app"."shared_seq"', 'CREATE SEQUENCE "app"."shipments_id_seq"',
    ])
    expect(p.tables[0].createSql).toMatch(/^CREATE TABLE "app"."customers" \(/)
    expect(p.tables[0].columns).toEqual(['id', 'Full Name', 'email', 'country', 'mood', 'moods', 'score', 'vibe', 'created'])
    expect(p.tables[1].columns).not.toContain('total') // generated: the target computes it
    expect(operations(p)[1]).toEqual([
      'CREATE TABLE "app"."orders"', 'COMMENT ON COLUMN "app"."orders"."total" IS \'amount × qty\'', 'load orders',
      'ALTER TABLE ONLY "app"."orders" ADD CONSTRAINT "orders_pkey" PRIMARY KEY', 'ALTER TABLE ONLY "app"."orders" ADD CONSTRAINT "orders_ref_key" UNIQUE',
      'CREATE INDEX orders_big ON orders USING btree', 'CREATE INDEX orders_customer ON orders USING btree', 'CREATE INDEX orders_note ON orders USING btree',
    ])
    expect(operations(p)[0]).toContain('ALTER SEQUENCE "app"."customers_id_seq" OWNED BY "app"."customers"."id"')
    expect(p.sequenceValues.map((v) => [v.sequence.name, v.forwardOnly])).toEqual([
      ['customers_id_seq', false], ['orders_id_seq', false], ['shared_seq', false], ['shipments_id_seq', false],
    ])
    expect(p.needsDdl).toBe(true)
  })

  it('leaves the data out with Structure only, and skips new tables with Data only', async () => {
    const structure = await plan(source, target, { tables: ['customers'], copyData: false })
    expect(actions(structure)).toEqual({ customers: 'create' })
    expect(operations(structure)[0]).not.toContain('load customers')
    expect(structure.sequenceValues).toEqual([])

    const data = await plan(source, target, { tables: ['customers'], copyStructure: false })
    expect(actions(data)).toEqual({ customers: 'skip' })
    expect(data.tables[0].skipReason).toBe("app.customers isn't in the target")
    expect(data.problems).toEqual(['Nothing would be copied: every chosen table is skipped'])
    expect(data.needsDdl).toBe(false)
  })

  it('follows the spec’s table for existing tables in each mode, and refuses an action a mode doesn’t offer', async () => {
    await existing('CREATE TABLE app.customers (id serial PRIMARY KEY, "Full Name" text, email text, country char(2), mood text, moods text[], score int, vibe text, created timestamptz)')
    const run = async (action: ExistingAction, copyStructure: boolean, copyData: boolean) => {
      const p = await plan(source, target, { tables: [['customers', action]], copyStructure, copyData })
      return { action: p.tables[0].action, exists: p.tables[0].exists, problems: p.tables[0].problems }
    }
    expect(await run('skip', true, true)).toEqual({ action: 'skip', exists: true, problems: [] })
    expect(await run('append', true, true)).toMatchObject({ action: 'append', problems: [] })
    expect(await run('replace', false, true)).toMatchObject({ action: 'replace', problems: [] })
    expect(await run('recreate', true, false)).toMatchObject({ action: 'recreate', problems: [] })
    expect((await run('append', true, false)).problems).toEqual(["Append isn't available for app.customers with Structure only"])
    expect((await run('recreate', false, true)).problems).toEqual(["Drop and recreate isn't available for app.customers with Data only"])

    const skipped = await plan(source, target, { tables: [['customers', 'skip'], 'orders'] })
    expect(skipped.tables[0].skipReason).toBe('app.customers exists in the target')
    const recreate = await plan(source, target, { tables: [['customers', 'recreate']] })
    expect(operations(recreate)[0].slice(0, 3)).toEqual(['DROP TABLE "app"."customers"', 'CREATE SEQUENCE "app"."customers_id_seq" AS integer INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1 NO CYCLE', 'CREATE TABLE "app"."customers"'].map((s) => s.split(' (')[0]))
    expect(recreate.tables[0].warnings).toContain('Drop and recreate locks app.customers: every read and write of it waits until the run ends')
  })

  it('makes a sequence the target already has only move forward', async () => {
    await existing('CREATE SEQUENCE app.shared_seq; CREATE TABLE app.orders (id bigint GENERATED ALWAYS AS IDENTITY, ref bigint, customer_id int, amount numeric, qty int, total numeric, note text, placed timestamptz, data jsonb, blob bytea, wait interval, ship_to char(2))')
    const p = await plan(source, target, { tables: [['orders', 'append'], 'shipments'] })
    expect(p.problems).toEqual([])
    expect(p.sequences).toEqual(['app.shipments_id_seq'])
    expect(p.sequenceValues.map((v) => [v.sequence.name, v.forwardOnly])).toEqual([['orders_id_seq', true], ['shared_seq', true], ['shipments_id_seq', false]])
  })

  it('makes foreign keys to tables copied or already in the target, and skips the others with the reason', async () => {
    const alone = await plan(source, target, { tables: ['orders'] })
    expect(alone.foreignKeys).toEqual([
      { table: 0, name: 'orders_customer_id_fkey', references: 'app.customers', made: false, reason: "app.customers isn't copied and isn't in the target" },
      { table: 0, name: 'orders_ship_to_fkey', references: 'app_ref.countries', made: true },
    ])
    expect(alone.foreignKeyStatements.map((s) => s.foreignKey)).toEqual([1])

    const both = await plan(source, target, { tables: ['orders', 'customers'] })
    expect(both.foreignKeys.find((fk) => fk.name === 'orders_customer_id_fkey')).toEqual({ table: 0, name: 'orders_customer_id_fkey', references: 'app.customers', made: true, referencedTable: 1 })

    await existing('CREATE TABLE app.customers (id int PRIMARY KEY)')
    const there = await plan(source, target, { tables: ['orders'] })
    expect(there.foreignKeys[0]).toMatchObject({ made: true, references: 'app.customers' })
    expect(there.foreignKeys[0].referencedTable).toBeUndefined()

    const mapped = await plan(source, target, { tables: ['orders', 'customers'], schemaMap: [{ source: 'app', target: 'app_copy' }] })
    expect(mapped.foreignKeys.map((fk) => fk.references)).toEqual(['app_copy.customers', 'app_ref.countries', 'app_ref.countries'])
    expect(mapped.foreignKeyStatements[0].statement.sql).toContain('REFERENCES "app_copy"."customers" ("id")')
  })

  it('loads existing tables parents first and deletes children first, in one group; recreates children first', async () => {
    await existing(`
      CREATE TABLE app.customers (id int PRIMARY KEY, "Full Name" text, email text, country char(2), mood text, moods text[], score int, vibe text, created timestamptz);
      CREATE TABLE app.orders (id bigint PRIMARY KEY, ref bigint, customer_id int REFERENCES app.customers, amount numeric, qty int, total numeric, note text, placed timestamptz, data jsonb, blob bytea, wait interval, ship_to char(2));
      CREATE TABLE app.employees (id int PRIMARY KEY, manager_id int REFERENCES app.employees, name text);`)
    const load = await plan(source, target, { tables: [['orders', 'replace'], ['employees', 'append'], ['customers', 'replace']] })
    expect(load.problems).toEqual([])
    expect(load.units.map((u) => u.tables.map((i) => load.tables[i].name))).toEqual([['customers', 'orders'], ['employees']])
    expect(operations(load)).toEqual([
      ['DELETE FROM "app"."orders"', 'DELETE FROM "app"."customers"', 'load customers', 'load orders'],
      ['load employees'],
    ])
    expect(load.tables[1].warnings).toEqual(['app.employees refers to itself: a row that refers to a row of a later batch fails. Drop and recreate avoids that'])
    expect(load.problems).toEqual([])

    const recreate = await plan(source, target, { tables: [['customers', 'recreate'], ['orders', 'recreate']] })
    expect(recreate.units.map((u) => recreate.tables[u.tables[0]].name)).toEqual(['orders', 'customers'])
  })

  it('stops on existing tables that refer to each other', async () => {
    await existing(`
      CREATE TABLE app.customers (id int PRIMARY KEY, "Full Name" text, email text, country char(2), mood text, moods text[], score int, vibe text, created timestamptz, last_order bigint);
      CREATE TABLE app.orders (id bigint PRIMARY KEY, ref bigint, customer_id int REFERENCES app.customers, amount numeric, qty int, total numeric, note text, placed timestamptz, data jsonb, blob bytea, wait interval, ship_to char(2));
      ALTER TABLE app.customers ADD FOREIGN KEY (last_order) REFERENCES app.orders;`)
    const p = await plan(source, target, { tables: [['orders', 'append'], ['customers', 'append']] })
    expect(p.problems).toEqual(['app.orders, app.customers refer to each other in the target, so none can be loaded first. Choose Drop and recreate for one, or deselect one'])
  })

  it('reports problems: a missing column, a schema onto itself, an unsupported kind, a view in the way, permissions', async () => {
    await existing(`
      CREATE TABLE app.orders (id bigint PRIMARY KEY, ref bigint, customer_id int, amount numeric, qty int, total numeric GENERATED ALWAYS AS (amount * qty) STORED, placed timestamptz, data jsonb, blob bytea, wait interval, ship_to char(2));
      CREATE VIEW app.events AS SELECT 1 AS id;`)
    const missing = await plan(source, target, { tables: [['orders', 'append']] })
    expect(missing.problems).toEqual(['app.orders in the target has no column "note"'])
    expect(missing.warnings).toContain("app.orders.total is generated in the target, so its values aren't copied")

    const view = await plan(source, target, { tables: [['events', 'append']] })
    expect(view.problems).toEqual(['app.events is a view in the target'])

    const kinds = await plan(source, target, { tables: ['measurements', 'measurements_2026', 'cars', 'vehicles'] })
    expect(kinds.problems).toEqual([
      "app.measurements is partitioned; partitioned tables aren't copied",
      "app.measurements_2026 is a partition; partitions aren't copied",
      "app.cars is in an inheritance tree; such tables aren't copied",
      "app.vehicles is in an inheritance tree; such tables aren't copied",
    ])

    const onto = await plan(source, source, { tables: ['customers'] }, { sameDatabase: true })
    expect(onto.problems).toContain("app can't be copied onto itself. Choose another target schema, such as app_copy")

    const noDdl = await plan(source, target, { tables: ['customers'] }, { permissions: ['write'] })
    expect(noDdl.problems).toEqual(["You need 'ddl' permission on the target connection"])
    const noWrite = await plan(source, target, { tables: ['customers'], copyStructure: false }, { permissions: ['ddl'] })
    expect(noWrite.problems).toContain("You need 'write' permission on the target connection")
    const recreateNeedsDdl = await plan(source, target, { tables: [['orders', 'recreate']], copyStructure: true }, { permissions: ['write', 'ddl'] })
    expect(recreateNeedsDdl.needsDdl).toBe(true)
    expect(recreateNeedsDdl.problems).toEqual([])
  })

  it('warns about cascading deletes and locks of Replace rows', async () => {
    await existing(`
      CREATE TABLE app.customers (id int PRIMARY KEY, "Full Name" text, email text, country char(2), mood text, moods text[], score int, vibe text, created timestamptz);
      CREATE TABLE app.audit (id int, customer_id int REFERENCES app.customers ON DELETE CASCADE);`)
    const p = await plan(source, target, { tables: [['customers', 'replace']] })
    expect(p.tables[0].warnings).toEqual([
      'Replace rows locks app.customers: updates and deletes of its rows wait until the run ends',
      'Replacing the rows of app.customers also deletes the rows of app.audit that refer to them (ON DELETE CASCADE)',
    ])
  })

  it('warns about expressions that name a renamed schema, found by the parser', async () => {
    const p = await plan(source, source, { tables: ['public.coded'], schemaMap: [{ source: 'public', target: 'public_copy' }, { source: 'app_ref', target: 'app_ref2' }] }, { sameDatabase: true })
    expect(p.problems).toEqual([])
    expect(p.tables[0].warnings).toEqual([
      "The default of public.coded.code names schema public, so the copy still uses public, not public_copy",
      'Constraint coded_code_check of public.coded names schema app_ref, so the copy still uses app_ref, not app_ref2',
      'Index coded_lower of public.coded names schema public, so the copy still uses public, not public_copy',
    ])
    const same = await plan(source, target, { tables: ['public.coded'], schemaMap: [{ source: 'public', target: 'public' }] })
    expect(same.tables[0].warnings).toEqual([])
  })

  it('counts what isn’t copied', async () => {
    const p = await plan(source, target, { tables: ['customers'] })
    expect(p.notCopied).toEqual({ views: 1, materializedViews: 1, functions: 2, procedures: 1, triggers: 0, rules: 0, policies: 1, sequences: 2, types: 1, storageSettings: 0 })
  })
})

describe.skipIf(!MAJORS.includes(16))('the plan on PostgreSQL 16', () => {
  let cluster: ScratchCluster
  beforeAll(async () => {
    cluster = await startCluster(16)
    await createDatabase(cluster, 'fx')
    await loadFixture(cluster, 'fx', ['base', 'clusters'])
    await createDatabase(cluster, 'empty')
  }, 60_000)
  afterAll(async () => { await cluster?.stop() })

  it('stops on a type from an extension the target lacks, with the hint', async () => {
    const request: MigrationRequest = { schemaMap: [{ source: 'app', target: 'app' }], tables: [{ schema: 'app', name: 'tags', action: 'skip' }], copyStructure: true, copyData: true, continueOnError: false }
    const sourceCatalog = await withDb(cluster, 'fx', (sql) => sql.begin('read only', (tx) => readSourceCatalog(tx, { schemas: ['app'], tables: request.tables })))
    const targetCatalog = await withDb(cluster, 'empty', (sql) => sql.begin((tx) => readTargetCatalog(tx, targetLookups(sourceCatalog, request))))
    const p = await planMigration(sourceCatalog, targetCatalog, request, { sameDatabase: false })
    expect(p.problems).toEqual(["app.tags.label uses type citext, from extension citext, which the target database doesn't have. Run CREATE EXTENSION citext there first"])
    const foreign = await plan(cluster, cluster, { tables: ['imported'] }, { database: 'fx', sameDatabase: true, ...{} })
    expect(foreign.problems).toContain("app.imported is a foreign table; foreign tables aren't copied")
  })
})
