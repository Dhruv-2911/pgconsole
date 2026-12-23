import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrate, MigrationCancelledError, newProgress, readAhead, type MigrationProgress, type MigrationResult } from '../server/lib/migration/run'
import type { ExistingAction, MigrationRequest } from '../server/lib/migration/plan'
import {
  createDatabase, databaseState, dependsOnlyOnItself, details, DROP_NOT_COPIED, FIXTURE_TABLES, loadFixture, MAJORS, pgDump, rowsOf,
  sequenceState, startCluster, startPglite, withDb, type ScratchCluster, type Side,
} from './migration-db'

// PGlite crashes on a statement of more than about 1,000 rows, so batches stay small there.
const PGLITE_LIMITS = { rows: 50, bytes: 64_000 }

interface Run {
  result: MigrationResult
  progress: MigrationProgress
  snapshots: MigrationProgress[]
  calls: number[]
}

type Tables = (string | [string, ExistingAction])[]

function request(map: Record<string, string>, tables: Tables, extra: Partial<MigrationRequest> = {}): MigrationRequest {
  return {
    schemaMap: Object.entries(map).map(([source, target]) => ({ source, target })),
    tables: tables.map((t) => {
      const [name, action] = typeof t === 'string' ? [t, 'skip' as ExistingAction] : t
      const dot = name.indexOf('.')
      return dot === -1 || name.startsWith('Odd') ? { schema: 'app', name, action } : { schema: name.slice(0, dot), name: name.slice(dot + 1), action }
    }),
    copyStructure: true,
    copyData: true,
    continueOnError: false,
    ...extra,
  }
}

async function runMigration(source: Side, target: Side, req: MigrationRequest, options: {
  signal?: AbortSignal
  limits?: { rows: number; bytes: number }
  permissions?: string[]
  onProgress?: (progress: MigrationProgress) => void
} = {}): Promise<Run> {
  const progress = newProgress()
  const snapshots: MigrationProgress[] = []
  const calls: number[] = []
  const result = await migrate({
    source: details(source.server, source.database),
    target: details(target.server, target.database),
    appUser: 'test',
    request: req,
    ...(options.permissions && { targetPermissions: new Set(options.permissions) }),
    signal: options.signal ?? new AbortController().signal,
    progress,
    onProgress: () => {
      calls.push(Date.now())
      snapshots.push({ ...progress, results: [...progress.results] })
      options.onProgress?.(progress)
    },
    batchLimits: options.limits,
  })
  return { result, progress, snapshots, calls }
}

async function expectSameRows(source: Side, target: Side, tables: { from: string; to: string }[]) {
  for (const { from, to } of tables) {
    const rows = await rowsOf(source.server, source.database, from)
    expect(rows.length, from).toBeGreaterThan(0)
    expect(await rowsOf(target.server, target.database, to), `${from} → ${to}`).toEqual(rows)
  }
}

const quoted = (schema: string, table: string) => `"${schema}"."${table.replaceAll('"', '""')}"`
const pairs = (tables: string[], from: string, to: string) => tables.map((t) => ({ from: quoted(from, t), to: quoted(to, t) }))

describe('readAhead', () => {
  it('asks for the next batch before the consumer is done with the current one, and never for two', async () => {
    const log: string[] = []
    let pending = 0
    let maxPending = 0
    let returned = false
    let i = 0
    const source: AsyncIterator<number> = {
      async next() {
        const n = ++i
        pending++
        maxPending = Math.max(maxPending, pending)
        log.push(`fetch ${n}`)
        await new Promise((resolve) => setTimeout(resolve, 5))
        pending--
        return n <= 4 ? { value: n, done: false } : { value: undefined, done: true }
      },
      async return() {
        returned = true
        return { value: undefined, done: true }
      },
    }
    for await (const n of readAhead(source)) {
      log.push(`start ${n}`)
      await new Promise((resolve) => setTimeout(resolve, 20))
      log.push(`end ${n}`)
    }
    expect(log.indexOf('fetch 2')).toBeLessThan(log.indexOf('end 1'))
    expect(log.indexOf('fetch 3')).toBeLessThan(log.indexOf('end 2'))
    expect(maxPending).toBe(1)
    expect(returned).toBe(false)
  })

  it('closes the source when the consumer stops, after the batch it asked for arrives', async () => {
    let returned = false
    let i = 0
    const source: AsyncIterator<number> = {
      next: async () => ({ value: ++i, done: false }),
      return: async () => {
        returned = true
        return { value: undefined, done: true }
      },
    }
    for await (const n of readAhead(source)) if (n === 2) break
    expect(i).toBe(3)
    expect(returned).toBe(true)
  })
})

describe('a migration between two PGlite servers', () => {
  let source: Side
  let target: Side

  beforeAll(async () => {
    const [a, b] = await Promise.all([startPglite(), startPglite()])
    source = { server: a, database: 'postgres' }
    target = { server: b, database: 'postgres' }
    await loadFixture(a, 'postgres', ['base'])
    // the import tests' all-types table
    await withDb(a, 'postgres', (sql) => sql.unsafe(`
      CREATE TABLE public.exp_sample (id int4 PRIMARY KEY, n numeric, f float8, b bool, j jsonb, t text, d date, x bytea, arr int4[]);
      INSERT INTO public.exp_sample
      SELECT g,
        CASE WHEN g % 7 = 0 THEN NULL ELSE '123456789012345678901234567890.5'::numeric + g END,
        g / 3.0::float8,
        CASE WHEN g % 11 = 0 THEN NULL ELSE g % 2 = 0 END,
        jsonb_build_object('g', g, 's', 'a"b'),
        CASE g % 5 WHEN 0 THEN NULL WHEN 1 THEN '=1+1' WHEN 2 THEN 'comma, "quote"' WHEN 3 THEN E'line\\nbreak' ELSE 'plain ' || g END,
        date '2026-01-01' + g,
        decode('00ff', 'hex'),
        ARRAY[g, g + 1]
      FROM generate_series(1, 200) g;`))
  }, 60_000)

  afterAll(async () => {
    await Promise.all([source?.server.stop(), target?.server.stop()])
  })

  it('copies the fixture and the all-types table, structure and data', async () => {
    const run = await runMigration(source, target, request({ app: 'app', app_ref: 'app_ref', public: 'public' },
      ['app_ref.countries', ...FIXTURE_TABLES, 'public.exp_sample']), { limits: PGLITE_LIMITS })
    expect(run.result.failed).toBe(0)
    expect(run.result.tables.every((t) => t.action === 'create' && t.error === undefined)).toBe(true)
    await expectSameRows(source, target, [...pairs(FIXTURE_TABLES, 'app', 'app'), { from: 'app_ref.countries', to: 'app_ref.countries' }, { from: 'public.exp_sample', to: 'public.exp_sample' }])
    expect(run.result.rows).toBe(run.result.tables.reduce((sum, t) => sum + t.rows, 0))
    expect(run.result.tables.find((t) => t.name === 'orders')!.rows).toBe(400)
    expect(await sequenceState(target, 'app')).toEqual(await sequenceState(source, 'app').then((s) => {
      delete s.unused_seq
      return s
    }))
    expect(run.result.foreignKeys.every((fk) => fk.made)).toBe(true)
    // ALWAYS identity ids are kept, and the target computes generated columns
    const ids = (side: Side) => withDb(side.server, side.database, async (sql) => (await sql`SELECT min(id)::int AS lo, max(id)::int AS hi, sum(total)::text AS t FROM app.orders`)[0])
    expect(await ids(target)).toEqual(await ids(source))
    // progress: table n of N, rows and totals
    expect(run.progress.tables).toBe(FIXTURE_TABLES.length + 2)
    expect(run.snapshots.map((s) => s.table).filter((n, i, all) => all.indexOf(n) === i)).toEqual(Array.from({ length: FIXTURE_TABLES.length + 2 }, (_, i) => i + 1))
    expect(run.progress.totalRows).toBe(run.result.rows)
    expect(run.progress.results.length).toBe(FIXTURE_TABLES.length + 2)
    // between a table's start and end, rows are reported at most twice a second
    for (let i = 1; i < run.snapshots.length; i++) {
      const [before, now] = [run.snapshots[i - 1], run.snapshots[i]]
      if (now.table === before.table && now.results.length === before.results.length) expect(run.calls[i] - run.calls[i - 1]).toBeGreaterThanOrEqual(490)
    }
  }, 60_000)

  it('copies the structure only: tables empty, sequences at their start values', async () => {
    const run = await runMigration(source, target, request({ app: 'app_s' }, FIXTURE_TABLES, { copyData: false }), { limits: PGLITE_LIMITS })
    expect(run.result.rows).toBe(0)
    for (const table of FIXTURE_TABLES) expect(await rowsOf(target.server, 'postgres', quoted('app_s', table))).toEqual([])
    const state = await sequenceState(target, 'app_s')
    expect(state.shared_seq).toBe('100 false')
    expect(state.orders_id_seq).toBe('1000 false')
    expect(state.bookings_id_seq).toBe('50 false')
  }, 60_000)
})

describe.skipIf(MAJORS.length === 0)('a migration between PostgreSQL clusters', () => {
  const clusters = new Map<number, ScratchCluster>()
  const tablesFor = (major: number) => [...FIXTURE_TABLES, 'tags', ...(major >= 18 ? ['readings'] : [])]
  let databases = 0

  async function newDatabase(cluster: ScratchCluster, citext = true): Promise<Side> {
    const database = `run${++databases}`
    await createDatabase(cluster, database)
    if (citext) await withDb(cluster, database, (sql) => sql.unsafe('CREATE EXTENSION citext SCHEMA public'))
    return { server: cluster, database }
  }

  beforeAll(async () => {
    for (const major of MAJORS) {
      const cluster = await startCluster(major)
      clusters.set(major, cluster)
      await createDatabase(cluster, 'fx')
      await loadFixture(cluster, 'fx', major >= 18 ? ['base', 'pg18', 'clusters'] : ['base', 'clusters'])
    }
  }, 180_000)
  afterAll(async () => {
    for (const cluster of clusters.values()) await cluster.stop()
  })

  for (const major of MAJORS) {
    it(`copies the fixture into app_copy in the same database on ${major}`, async () => {
      const side = { server: clusters.get(major)!, database: 'fx' }
      const run = await runMigration(side, side, request({ app: 'app_copy' }, tablesFor(major)))
      expect(run.result.failed).toBe(0)
      await expectSameRows(side, side, pairs(tablesFor(major), 'app', 'app_copy'))
      const copied = await sequenceState(side, 'app_copy')
      const original = await sequenceState(side, 'app')
      delete original.unused_seq
      expect(copied).toEqual(original)
      await dependsOnlyOnItself(side, 'app_copy')
    }, 60_000)
  }

  it.runIf(MAJORS.includes(16) && MAJORS.includes(19))('copies from 16 to 19 and from 19 to 16', async () => {
    for (const [from, to] of [[16, 19], [19, 16]]) {
      const source = { server: clusters.get(from)!, database: 'fx' }
      const target = await newDatabase(clusters.get(to)!)
      const tables = tablesFor(Math.min(from, to))
      const run = await runMigration(source, target, request({ app: 'app', app_ref: 'app_ref' }, ['app_ref.countries', ...tables]))
      expect(run.result.failed).toBe(0)
      await expectSameRows(source, target, [...pairs(tables, 'app', 'app'), { from: 'app_ref.countries', to: 'app_ref.countries' }])
    }
  }, 60_000)

  it('copies under the same names into another database, which pg_dump prints the same', async () => {
    const major = MAJORS[MAJORS.length - 1]
    const cluster = clusters.get(major)!
    const source = await newDatabase(cluster, false)
    await loadFixture(cluster, source.database, major >= 18 ? ['base', 'pg18', 'clusters'] : ['base', 'clusters'])
    const target = await newDatabase(cluster)
    const run = await runMigration(source, target, request({ app: 'app', app_ref: 'app_ref' }, ['app_ref.countries', ...tablesFor(major)]))
    expect(run.result.failed).toBe(0)
    await expectSameRows(source, target, pairs(tablesFor(major), 'app', 'app'))
    await withDb(cluster, source.database, (sql) => sql.unsafe(DROP_NOT_COPIED))
    const dump = (side: Side) => pgDump(cluster.binDir, side.server, side.database, ['app', 'app_ref'])
    expect(await dump(target)).toBe(await dump(source))
  }, 60_000)
})

describe('existing tables, failures and cancel, between two PGlite servers', () => {
  let source: Side
  let target: Side
  const pglite = { limits: PGLITE_LIMITS }
  const BOTH = { app: 'app', app_ref: 'app_ref' }

  beforeAll(async () => {
    const [a, b] = await Promise.all([startPglite(), startPglite()])
    source = { server: a, database: 'postgres' }
    target = { server: b, database: 'postgres' }
    await loadFixture(a, 'postgres', ['base'])
  }, 60_000)

  afterAll(async () => {
    await Promise.all([source?.server.stop(), target?.server.stop()])
  })

  // The target starts with copies of some tables, made by a run.
  async function startWith(tables: Tables, extra: Partial<MigrationRequest> = {}, sql = '') {
    await withDb(target.server, 'postgres', (db) => db.unsafe('DROP SCHEMA IF EXISTS app CASCADE; DROP SCHEMA IF EXISTS app_ref CASCADE; DROP SCHEMA IF EXISTS app_c CASCADE'))
    if (tables.length > 0) await runMigration(source, target, request(BOTH, tables, extra), pglite)
    if (sql) await withDb(target.server, 'postgres', (db) => db.unsafe(sql))
  }
  const failure = (promise: Promise<unknown>) => promise.then(() => { throw new Error('expected the run to fail') }, (err: unknown) => err as Error)

  it('appends to existing tables, parents first, and moves their sequences only forward', async () => {
    // (orders' NOT VALID foreign key to countries would still refuse the source's row that breaks it)
    await startWith(['app_ref.countries', 'customers', 'orders'], { copyData: false },
      "SELECT setval('app.shared_seq', 99999); ALTER TABLE app.orders DROP CONSTRAINT orders_ship_to_fkey")
    const run = await runMigration(source, target, request(BOTH, [['orders', 'append'], ['customers', 'append'], ['app_ref.countries', 'append']], { copyStructure: false }), pglite)
    expect(run.result.tables.map((t) => [t.name, t.action, t.rows])).toEqual([['orders', 'append', 400], ['customers', 'append', 298], ['countries', 'append', 4]])
    await expectSameRows(source, target, pairs(['customers', 'orders'], 'app', 'app'))
    const state = await sequenceState(target, 'app')
    expect(state.customers_id_seq).toBe('300 true')
    expect(state.orders_id_seq).toBe('1802 true')
    expect(state.shared_seq).toBe('99999 true') // ahead of the source: left there
  }, 60_000)

  it('replaces rows, children first, and never moves a sequence back', async () => {
    await startWith(['app_ref.countries', 'customers'], {}, `
      INSERT INTO app.customers (id, "Full Name", email, created) SELECT g, 'extra', 'extra' || g, now() FROM generate_series(1000, 1010) g;
      SELECT setval('app.customers_id_seq', 5000);`)
    const run = await runMigration(source, target, request(BOTH, [['app_ref.countries', 'replace'], ['customers', 'replace']]), pglite)
    expect(run.result.failed).toBe(0)
    await expectSameRows(source, target, [...pairs(['customers'], 'app', 'app'), { from: 'app_ref.countries', to: 'app_ref.countries' }])
    expect((await sequenceState(target, 'app')).customers_id_seq).toBe('5000 true')
  }, 60_000)

  it('drops and recreates existing tables, children first', async () => {
    await startWith(['app_ref.countries', 'customers'], {}, "ALTER TABLE app.customers ADD COLUMN extra int; INSERT INTO app_ref.countries VALUES ('FR', 'France')")
    const run = await runMigration(source, target, request(BOTH, [['app_ref.countries', 'recreate'], ['customers', 'recreate']]), pglite)
    expect(run.result.tables.map((t) => t.action)).toEqual(['recreate', 'recreate'])
    await expectSameRows(source, target, [...pairs(['customers'], 'app', 'app'), { from: 'app_ref.countries', to: 'app_ref.countries' }])
    const columns = await withDb(target.server, 'postgres', async (db) => (await db`SELECT attname FROM pg_attribute WHERE attrelid = 'app.customers'::regclass AND attnum > 0 AND NOT attisdropped`).map((r) => r.attname))
    expect(columns).not.toContain('extra')
    expect(run.result.foreignKeys).toEqual([{ table: 'app.customers', name: 'customers_country_fkey', references: 'app_ref.countries', made: true }])
  }, 60_000)

  it('skips existing tables by default, and drops and recreates with Structure only', async () => {
    await startWith(['app_ref.countries', 'customers'], {}, "DELETE FROM app.customers WHERE id > 100")
    const before = await rowsOf(target.server, 'postgres', 'app.customers')
    const skip = await runMigration(source, target, request(BOTH, ['customers', 'employees']), pglite)
    expect(skip.result.tables.map((t) => [t.name, t.action, t.skipReason])).toEqual([['customers', 'skip', 'app.customers exists in the target'], ['employees', 'create', undefined]])
    expect(await rowsOf(target.server, 'postgres', 'app.customers')).toEqual(before)

    await runMigration(source, target, request(BOTH, [['customers', 'recreate']], { copyData: false }), pglite)
    expect(await rowsOf(target.server, 'postgres', 'app.customers')).toEqual([])
  }, 60_000)

  it('rolls everything back on a failure, naming the table, the rows and Postgres’s reason', async () => {
    await startWith(['app_ref.countries', 'customers'])
    const before = await databaseState(target)
    const err = await failure(runMigration(source, target, request(BOTH, ['employees', ['customers', 'append'], 'orders']), pglite))
    expect(err.message).toBe('app.customers, rows 1–50: duplicate key value violates unique constraint "customers_email_key" (Key (email)=(user1@example.com) already exists.)')
    expect(await databaseState(target)).toEqual(before)
  }, 60_000)

  it('goes on after a failed table with Continue on error, and skips foreign keys to it', async () => {
    await startWith(['app_ref.countries', 'customers'], {}, 'CREATE VIEW app_ref.country_names AS SELECT name FROM app_ref.countries')
    const before = await databaseState(target)
    const run = await runMigration(source, target, request(BOTH,
      [['app_ref.countries', 'recreate'], ['customers', 'append'], 'orders', 'order_lines'], { continueOnError: true }), pglite)
    const result = Object.fromEntries(run.result.tables.map((t) => [t.name, t]))
    expect(result.countries.error).toMatch(/^app_ref\.countries: cannot drop table app_ref\.countries because other objects depend on it/)
    expect(result.countries.error).toContain('view app_ref.country_names depends on table app_ref.countries')
    expect(result.customers.error).toBe('app.customers, rows 1–50: duplicate key value violates unique constraint "customers_email_key" (Key (email)=(user1@example.com) already exists.)')
    expect([result.orders.rows, result.order_lines.rows]).toEqual([400, 266])
    expect(run.result.failed).toBe(2)
    expect(run.result.foreignKeys.filter((fk) => !fk.made)).toEqual([
      { table: 'app.orders', name: 'orders_customer_id_fkey', references: 'app.customers', made: false, reason: 'app.customers failed' },
      { table: 'app.orders', name: 'orders_ship_to_fkey', references: 'app_ref.countries', made: false, reason: 'app_ref.countries failed' },
    ])
    expect(run.result.foreignKeys.find((fk) => fk.name === 'order_lines_order_fkey')!.made).toBe(true)
    // the failed tables are as they were; the rest are copied
    const after = await databaseState(target)
    for (const table of ['app_ref.countries', 'app.customers']) expect(after.rows[table]).toBe(before.rows[table])
    expect(after.relations.find((r) => r.name === 'country_names')).toBeDefined()
    await expectSameRows(source, target, pairs(['orders', 'order_lines'], 'app', 'app'))
  }, 60_000)

  it('deletes the rows that refer to a replaced table with ON DELETE CASCADE, as Review warns', async () => {
    await startWith(['app_ref.countries', 'customers', 'orders'])
    const run = await runMigration(source, target, request(BOTH, [['customers', 'replace']]), pglite)
    expect(run.result.failed).toBe(0)
    expect(await rowsOf(target.server, 'postgres', 'app.orders')).toEqual([])
  }, 60_000)

  it('cancels between batches: nothing is committed and both connections are closed', async () => {
    await startWith([])
    const controller = new AbortController()
    const err = await failure(runMigration(source, target, request({ app: 'app_c' }, FIXTURE_TABLES), {
      ...pglite,
      signal: controller.signal,
      onProgress: (progress) => { if (progress.table === 3) controller.abort() },
    }))
    expect(err).toBeInstanceOf(MigrationCancelledError)
    expect(err.message).toBe('The migration was cancelled; nothing was changed')
    // PGlite serves one connection at a time: these connect only if the run closed its own
    expect(await withDb(target.server, 'postgres', async (db) => (await db`SELECT to_regnamespace('app_c') AS found`)[0].found)).toBeNull()
    expect(await rowsOf(source.server, 'postgres', 'app_ref.countries')).toHaveLength(4)
  }, 60_000)
})

describe.skipIf(MAJORS.length === 0)('cancel and concurrent writes on a PostgreSQL cluster', () => {
  let cluster: ScratchCluster
  const side = () => ({ server: cluster, database: 'slow' })

  beforeAll(async () => {
    cluster = await startCluster(MAJORS[MAJORS.length - 1])
    await createDatabase(cluster, 'slow')
    // An index whose build takes 20 seconds: its function sleeps 50 ms a row in the copy.
    await withDb(cluster, 'slow', (sql) => sql.unsafe(`
      CREATE FUNCTION public.slow(i int) RETURNS int LANGUAGE plpgsql IMMUTABLE AS 'BEGIN RETURN i; END';
      CREATE SCHEMA big;
      CREATE TABLE big.t (id int PRIMARY KEY, v text);
      INSERT INTO big.t SELECT g, 'row ' || g FROM generate_series(1, 400) g;
      CREATE INDEX t_slow ON big.t (public.slow(id));
      CREATE OR REPLACE FUNCTION public.slow(i int) RETURNS int LANGUAGE plpgsql IMMUTABLE AS 'BEGIN PERFORM pg_sleep(0.05); RETURN i; END';`))
  }, 60_000)
  afterAll(async () => { await cluster?.stop() })

  const ours = () => withDb(cluster, 'slow', async (sql) =>
    (await sql`SELECT state, query FROM pg_stat_activity WHERE application_name = 'pgconsole/test'`) as unknown as { state: string; query: string }[])

  it('lets writes to a source table through, and cancels an index build within about a second', async () => {
    const controller = new AbortController()
    const run = runMigration(side(), side(), request({ big: 'big_copy' }, ['big.t']), { signal: controller.signal })
    run.catch(() => {})
    // wait for the copy's index build
    const deadline = Date.now() + 20_000
    while (!(await ours()).some((s) => s.state === 'active' && s.query.startsWith('CREATE INDEX t_slow'))) {
      if (Date.now() > deadline) throw new Error('the index build never started')
      await new Promise((resolve) => setTimeout(resolve, 50))
    }

    // The run holds ACCESS SHARE on big.t: an INSERT doesn't wait for it.
    const insertStarted = Date.now()
    await withDb(cluster, 'slow', (sql) => sql.unsafe("SET lock_timeout = '2s'; INSERT INTO big.t VALUES (401, 'during the run')"))
    expect(Date.now() - insertStarted).toBeLessThan(1000)

    const cancelled = Date.now()
    controller.abort()
    const err = await run.then(() => undefined, (e: unknown) => e)
    expect(Date.now() - cancelled).toBeLessThan(1500)
    expect(err).toBeInstanceOf(MigrationCancelledError)
    expect(await withDb(cluster, 'slow', async (sql) => (await sql`SELECT to_regnamespace('big_copy') AS found`)[0].found)).toBeNull()
    // both connections are closed
    for (let i = 0; i < 40 && (await ours()).length > 0; i++) await new Promise((resolve) => setTimeout(resolve, 50))
    expect(await ours()).toEqual([])
  }, 60_000)
})
