// The data migration at scale (SPEC-data-migration.md, criterion 8), between scratch
// PostgreSQL 16 and 19 clusters: 1,000,000 rows of ten columns in under 30 seconds, and
// 200,000 rows of 10 KB text (2 GB of values), each with this process's memory growing by
// less than 200 MB. The servers make the rows, so the memory measured is the run's.
// PGCONSOLE_SCALE_TEST=1 pnpm vitest run tests/migration.scale.test.ts
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrate, newProgress } from '../server/lib/migration/run'
import { createDatabase, details, MAJORS, startCluster, withDb, type ScratchCluster, type Side } from './migration-db'

const ROWS = 1_000_000
const WIDE_ROWS = 200_000
const MAX_SECONDS = 30
const MAX_GROWTH_MB = 200

const enabled = !!process.env.PGCONSOLE_SCALE_TEST && MAJORS.includes(16) && MAJORS.includes(19)

describe.skipIf(!enabled)('a migration at scale, from 16 to 19', () => {
  let from: ScratchCluster
  let to: ScratchCluster
  const source = (): Side => ({ server: from, database: 'scale' })
  const target = (): Side => ({ server: to, database: 'scale' })

  beforeAll(async () => {
    [from, to] = await Promise.all([startCluster(16), startCluster(19)])
    await Promise.all([createDatabase(from, 'scale'), createDatabase(to, 'scale')])
    await withDb(from, 'scale', (sql) => sql.unsafe(`
      CREATE TABLE public.big (
        id int PRIMARY KEY, n bigint, amount numeric(14,4), label text, at timestamptz, day date, flag boolean, data jsonb, key uuid, ratio float8);
      INSERT INTO public.big SELECT g, g::bigint * 1000003, g * 1.2345, 'label ' || g, timestamptz '2026-01-01 00:00:00+00' + g * interval '1 second',
        date '2026-01-01' + g % 3650, g % 3 = 0, jsonb_build_object('g', g, 'tag', 'x' || g % 100), md5(g::text)::uuid, g / 7.0::float8
      FROM generate_series(1, ${ROWS}) g;
      CREATE INDEX big_label ON public.big (label);
      CREATE TABLE public.wide (id int PRIMARY KEY, body text);
      INSERT INTO public.wide SELECT g, repeat(md5(g::text), 320) FROM generate_series(1, ${WIDE_ROWS}) g;
      ANALYZE public.big, public.wide;`))
  }, 600_000)

  afterAll(async () => {
    await Promise.all([from?.stop(), to?.stop()])
  })

  async function copy(table: string) {
    if (global.gc) global.gc()
    const before = process.memoryUsage().rss
    let peak = before
    const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss) }, 50)
    const started = Date.now()
    const result = await migrate({
      source: details(from, 'scale'),
      target: details(to, 'scale'),
      appUser: 'scale-test',
      request: { schemaMap: [{ source: 'public', target: 'public' }], tables: [{ schema: 'public', name: table, action: 'skip' }], copyStructure: true, copyData: true, continueOnError: false },
      signal: new AbortController().signal,
      progress: newProgress(),
      onProgress: () => {},
    })
    clearInterval(sampler)
    peak = Math.max(peak, process.memoryUsage().rss)
    const seconds = (Date.now() - started) / 1000
    const growthMb = (peak - before) / 2 ** 20
    console.log(`${table}: ${result.rows} rows in ${seconds.toFixed(1)} s (${Math.round(result.rows / seconds)} rows/s), RSS ${(before / 2 ** 20).toFixed(0)} → peak ${(peak / 2 ** 20).toFixed(0)} MB (growth ${growthMb.toFixed(0)} MB)`)
    return { rows: result.rows, seconds, growthMb }
  }

  const checksum = (side: Side, table: string) => withDb(side.server, side.database, async (sql) => {
    await sql.unsafe("SET TimeZone = 'UTC'; SET extra_float_digits = 3")
    return (await sql.unsafe(`SELECT count(*)::int AS n, sum(hashtextextended(t::text, 0))::text AS h FROM public.${table} t`))[0]
  })

  it(`copies ${ROWS.toLocaleString('en-US')} rows of ten columns in under ${MAX_SECONDS} s, memory growing by under ${MAX_GROWTH_MB} MB`, async () => {
    const { rows, seconds, growthMb } = await copy('big')
    expect(rows).toBe(ROWS)
    expect(seconds).toBeLessThan(MAX_SECONDS)
    expect(growthMb).toBeLessThan(MAX_GROWTH_MB)
    expect(await checksum(target(), 'big')).toEqual(await checksum(source(), 'big'))
  }, 600_000)

  it(`copies ${WIDE_ROWS.toLocaleString('en-US')} rows of 10 KB text (2 GB), memory growing by under ${MAX_GROWTH_MB} MB`, async () => {
    const { rows, growthMb } = await copy('wide')
    expect(rows).toBe(WIDE_ROWS)
    expect(growthMb).toBeLessThan(MAX_GROWTH_MB)
    expect(await checksum(target(), 'wide')).toEqual(await checksum(source(), 'wide'))
  }, 600_000)
})
