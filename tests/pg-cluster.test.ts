import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import postgres from 'postgres'
import { installedMajors, startCluster, type ScratchCluster } from './pg-cluster'

const majors = installedMajors()

describe.skipIf(majors.length === 0)('scratch clusters', () => {
  const newest = majors[majors.length - 1]
  let cluster: ScratchCluster

  beforeAll(async () => {
    cluster = await startCluster(newest)
  }, 60_000)

  afterAll(async () => {
    await cluster?.stop()
  })

  it(`starts PostgreSQL ${newest} on 127.0.0.1 with trust auth for postgres`, async () => {
    const sql = postgres({ host: cluster.host, port: cluster.port, user: cluster.user, database: 'postgres', max: 1 })
    try {
      const [row] = await sql`SELECT current_setting('server_version_num')::int / 10000 AS major`
      expect(row.major).toBe(newest)
    } finally {
      await sql.end()
    }
  })
})
