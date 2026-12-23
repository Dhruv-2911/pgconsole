import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrate, newProgress, readAhead, type MigrationProgress, type MigrationResult } from '../server/lib/migration/run'
import type { ExistingAction, MigrationRequest } from '../server/lib/migration/plan'
import {
  createDatabase, dependsOnlyOnItself, details, DROP_NOT_COPIED, FIXTURE_TABLES, loadFixture, MAJORS, pgDump, rowsOf, sequenceState,
  startCluster, startPglite, withDb, type ScratchCluster, type Side,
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

async function runMigration(source: Side, target: Side, req: MigrationRequest, options: { signal?: AbortSignal; limits?: { rows: number; bytes: number }; permissions?: string[] } = {}): Promise<Run> {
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
