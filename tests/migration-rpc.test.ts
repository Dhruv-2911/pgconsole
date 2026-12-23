import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Code, ConnectError, type HandlerContext } from '@connectrpc/connect'
import type { PartialMessage } from '@bufbuild/protobuf'
import { GetAuditLogEntriesRequest, ListMigrationTablesRequest, MigrationRequest, type MigrateDataResponse } from '../src/gen/query_pb'
// server/connect.ts registers the services as it loads, and query-service imports it: load it first.
import '../server/connect'
import { queryServiceHandlers } from '../server/services/query-service'
import { loadConfigFromString, loadDemoConfig, parseConfig, setLoadedConfig } from '../server/lib/config'
import { clearAuditEventsForTest, listAuditEvents } from '../server/lib/audit'
import { databaseState, loadFixture, rowsOf, startPglite, withDb, type Side } from './migration-db'

const GUEST = { email: 'guest', name: 'Guest' }
const ALICE = { email: 'alice@example.com', name: 'Alice' }

let source: Side
let target: Side

const connectionsToml = (extra = '') => `${extra}
[[connections]]
id = "src"
name = "Source PGlite"
host = "127.0.0.1"
port = ${source.server.port}
database = "postgres"
username = "postgres"
ssl_mode = "disable"
lazy = true

[[connections]]
id = "dst"
name = "Target PGlite"
host = "127.0.0.1"
port = ${target.server.port}
database = "postgres"
username = "postgres"
ssl_mode = "disable"
lazy = true
`

async function asAlice(sourcePermissions: string[], targetPermissions: string[]) {
  const rule = (connection: string, permissions: string[]) => permissions.length === 0 ? '' : `
[[iam]]
connection = "${connection}"
permissions = ${JSON.stringify(permissions)}
members = ["user:alice@example.com"]
`
  await loadConfigFromString(connectionsToml(`
[auth]
jwt_secret = "test-secret-key-at-least-32-characters-long"

[[users]]
email = "alice@example.com"
password = "pw"
${rule('src', sourcePermissions)}${rule('dst', targetPermissions)}`))
}

function context(signal: AbortSignal = new AbortController().signal, user = GUEST): HandlerContext {
  return { values: new Map([['user', user]]), signal } as unknown as HandlerContext
}

const REQUEST: PartialMessage<MigrationRequest> = {
  sourceConnectionId: 'src',
  targetConnectionId: 'dst',
  schemaMap: [{ source: 'app', target: 'app' }],
  // (PGlite crashes on orders' 400 rows in one INSERT, so the RPCs, with the real batch size, copy smaller tables)
  tables: ['customers', 'events', 'employees'].map((name) => ({ schema: 'app', name, action: 'skip' })),
  copyStructure: true,
  copyData: true,
}

const plan = (req: PartialMessage<MigrationRequest> = REQUEST, user = GUEST) =>
  queryServiceHandlers.planMigration!(new MigrationRequest(req), context(undefined, user))

async function migrateRpc(req: PartialMessage<MigrationRequest> = REQUEST, options: { user?: typeof GUEST; signal?: AbortSignal; onResponse?: (res: PartialMessage<MigrateDataResponse>) => void } = {}) {
  const responses: PartialMessage<MigrateDataResponse>[] = []
  for await (const res of queryServiceHandlers.migrateData!(new MigrationRequest(req), context(options.signal, options.user))) {
    responses.push(res)
    options.onResponse?.(res)
  }
  return responses
}

async function rpcFailure(promise: unknown): Promise<ConnectError> {
  try {
    await promise
  } catch (err) {
    return ConnectError.from(err)
  }
  throw new Error('expected the call to fail')
}

beforeAll(async () => {
  const [a, b] = await Promise.all([startPglite(), startPglite()])
  source = { server: a, database: 'postgres' }
  target = { server: b, database: 'postgres' }
  await loadFixture(a, 'postgres', ['base'])
}, 60_000)

afterAll(async () => {
  await Promise.all([source?.server.stop(), target?.server.stop()])
})

beforeEach(async () => {
  await loadConfigFromString(connectionsToml())
  clearAuditEventsForTest()
  await withDb(target.server, 'postgres', (sql) => sql.unsafe('DROP SCHEMA IF EXISTS app CASCADE'))
})

describe('the migration RPCs', () => {
  it('ListMigrationTables lists kinds and estimates', async () => {
    const { tables } = await queryServiceHandlers.listMigrationTables!(new ListMigrationTablesRequest({ connectionId: 'src', schemas: ['app'] }), context())
    const byName = Object.fromEntries(tables!.map((t) => [t.name, t]))
    expect(byName.orders).toMatchObject({ schema: 'app', kind: 'table' })
    expect(byName.measurements.kind).toBe('partitioned')
    expect(byName.cars.kind).toBe('inheritance')
    expect(byName.big_orders).toBeUndefined()
  })

  it('PlanMigration gives the plan, and changes nothing', async () => {
    const before = await databaseState(target)
    const res = await plan()
    expect(res.tables!.map((t) => [t.name, t.action, t.exists])).toEqual([['customers', 'create', false], ['events', 'create', false], ['employees', 'create', false]])
    expect(res.tables![0].createSql).toMatch(/^CREATE TABLE "app"."customers" \(/)
    expect(res.schemas).toEqual(['app'])
    expect(res.types).toEqual(['app.mood', 'app.cheerful', 'app.positive_int'])
    expect(res.sequences).toEqual(['app.customers_id_seq'])
    expect(res.foreignKeys!.find((fk) => fk.name === 'customers_country_fkey')).toMatchObject({ table: 'app.customers', made: false, reason: "app_ref.countries isn't copied and isn't in the target" })
    expect(res.notCopied).toMatchObject({ views: 1, rules: 1, policies: 1 })
    expect(res.problems).toEqual([])
    expect(await databaseState(target)).toEqual(before)
  })

  it('MigrateData streams progress and each table’s result, then the summary', async () => {
    const responses = await migrateRpc()
    const last = responses.at(-1)!
    expect(last).toMatchObject({ done: true, tables: 3, failed: 0 })
    expect(last.results!.map((r) => [r.name, r.action, Number(r.rows)])).toEqual([['customers', 'create', 298], ['events', 'create', 250], ['employees', 'create', 200]])
    expect(Number(last.totalRows)).toBe(748)
    const streamed = responses.slice(0, -1)
    expect(streamed.flatMap((r) => r.results!.map((t) => t.name)).sort()).toEqual(['customers', 'employees', 'events'])
    expect(streamed.map((r) => r.table)).toContain(3)
    expect(await rowsOf(target.server, 'postgres', 'app.events')).toEqual(await rowsOf(source.server, 'postgres', 'app.events'))
  })

  it('reports a plan’s problems as FailedPrecondition, and refuses the demo', async () => {
    const err = await rpcFailure(migrateRpc({ ...REQUEST, tables: [{ schema: 'app', name: 'measurements', action: 'skip' }] }))
    expect(err.code).toBe(Code.FailedPrecondition)
    expect(err.rawMessage).toBe("app.measurements is partitioned; partitioned tables aren't copied")

    loadDemoConfig(source.server.port)
    for (const call of [
      queryServiceHandlers.listMigrationTables!(new ListMigrationTablesRequest({ connectionId: 'demo', schemas: ['app'] }), context()),
      plan({ ...REQUEST, sourceConnectionId: 'demo', targetConnectionId: 'demo' }),
      migrateRpc({ ...REQUEST, sourceConnectionId: 'demo', targetConnectionId: 'demo' }),
    ]) {
      const refused = await rpcFailure(call)
      expect(refused.code).toBe(Code.FailedPrecondition)
      expect(refused.rawMessage).toBe("Data migration isn't available in the demo")
    }
  })
})

describe('the migration RPCs: permissions', () => {
  const ALL = ['read', 'write', 'ddl', 'export']

  async function expectRefused(call: () => unknown, permission: string, connectionName: string) {
    const before = await databaseState(target)
    const err = await rpcFailure(call())
    expect(err.code).toBe(Code.PermissionDenied)
    expect(err.rawMessage).toContain(`'${permission}'`)
    expect(err.rawMessage).toContain(connectionName)
    expect(await databaseState(target)).toEqual(before)
  }

  it('needs read and export on the source', async () => {
    for (const permissions of [['export', 'write'], ['read', 'write']]) {
      await asAlice(permissions, ALL)
      const missing = permissions.includes('read') ? 'export' : 'read'
      await expectRefused(() => plan(REQUEST, ALICE), missing, 'Source PGlite')
      await expectRefused(() => migrateRpc(REQUEST, { user: ALICE }), missing, 'Source PGlite')
    }
  })

  it('needs write on the target, and ddl with Structure or Drop and recreate', async () => {
    await asAlice(['read', 'export'], ['read', 'ddl'])
    await expectRefused(() => migrateRpc({ ...REQUEST, copyStructure: false }, { user: ALICE }), 'write', 'Target PGlite')
    expect((await plan({ ...REQUEST, copyStructure: false }, ALICE)).problems).toContain("You need 'write' permission on the target connection")

    await asAlice(['read', 'export'], ['read', 'write'])
    await expectRefused(() => migrateRpc(REQUEST, { user: ALICE }), 'ddl', 'Target PGlite')
    expect((await plan(REQUEST, ALICE)).problems).toEqual(["You need 'ddl' permission on the target connection"])
    const recreate = { ...REQUEST, copyStructure: false, tables: [{ schema: 'app', name: 'customers', action: 'recreate' }] }
    await expectRefused(() => migrateRpc(recreate, { user: ALICE }), 'ddl', 'Target PGlite')
  })

  it('hides a target the user has no permission on', async () => {
    await asAlice(['read', 'export'], [])
    expect((await rpcFailure(plan(REQUEST, ALICE))).code).toBe(Code.NotFound)
  })

  it('allows everything in settings mode', async () => {
    setLoadedConfig(parseConfig(connectionsToml()))
    const responses = await migrateRpc(REQUEST)
    expect(responses.at(-1)).toMatchObject({ done: true, failed: 0 })
  })
})

describe('the migration RPCs: audit', () => {
  it('records each completed, failed and cancelled run on both connections', async () => {
    await migrateRpc({ ...REQUEST, tables: [{ schema: 'app', name: 'customers', action: 'skip' }] })
    await rpcFailure(migrateRpc({ ...REQUEST, tables: [{ schema: 'app', name: 'customers', action: 'append' }], copyStructure: false }))
    const controller = new AbortController()
    const cancelled = await rpcFailure(migrateRpc(REQUEST, { signal: controller.signal, onResponse: () => controller.abort() }))
    expect(cancelled.code).toBe(Code.Canceled)
    expect(cancelled.rawMessage).toBe('The migration was cancelled; nothing was changed')

    const sourceEvents = listAuditEvents('src', 10).reverse()
    const targetEvents = listAuditEvents('dst', 10).reverse()
    expect(sourceEvents).toHaveLength(3)
    expect(targetEvents).toHaveLength(3)
    expect(sourceEvents[0]).toMatchObject({
      action: 'data.migrate', actor: 'guest', connection: 'src', database: 'postgres', role: 'source', other_connection: 'dst', other_database: 'postgres',
      tables: [{ table: 'app.customers', target: 'app.customers', action: 'create', rows: 298, outcome: 'completed' }],
      row_count: 298, outcome: 'completed', success: true,
    })
    expect(targetEvents[0]).toMatchObject({ connection: 'dst', role: 'target', other_connection: 'src', outcome: 'completed', row_count: 298 })
    expect(targetEvents[1]).toMatchObject({ outcome: 'failed', success: false, row_count: 0 })
    expect(targetEvents[1].action === 'data.migrate' && targetEvents[1].error).toMatch(/^app\.customers, rows 1–298: duplicate key value violates unique constraint/)
    expect(targetEvents[2]).toMatchObject({ outcome: 'cancelled', success: false })

    const { entries } = await queryServiceHandlers.getAuditLogEntries!(new GetAuditLogEntriesRequest({ connectionId: 'dst' }), context())
    expect(entries?.at(-1)).toMatchObject({ action: 'data.migrate', sql: 'from src/postgres: create app.customers', rowCount: 298, success: true })
  }, 60_000)
})
