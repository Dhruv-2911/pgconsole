import { existsSync } from 'fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { listMigrationTables, readSourceCatalog, readTargetCatalog, type SourceCatalog } from '../server/lib/migration/catalog'
import { createDatabase, loadFixture, MAJORS, processesIn, startCluster, startPglite, withDb, type FixturePart, type ScratchCluster, type TestServer } from './migration-db'

interface Setup {
  name: string
  major: number
  database: string
  parts: FixturePart[]
  start(): Promise<TestServer & Partial<ScratchCluster>>
}

const SETUPS: Setup[] = [
  { name: 'PGlite', major: 17, database: 'postgres', parts: ['base'], start: startPglite },
  ...MAJORS.map((major) => ({
    name: `PostgreSQL ${major}`, major, database: 'fx',
    parts: (major >= 18 ? ['base', 'pg18', 'clusters'] : ['base', 'clusters']) as FixturePart[],
    start: () => startCluster(major),
  })),
]

const APP_TABLES = ['customers', 'employees', 'orders', 'order_lines', 'shipments', 'returns', 'events', 'bookings', 'Odd "Names" Here']

describe.each(SETUPS)('the catalog on $name', (setup) => {
  let server: TestServer & Partial<ScratchCluster>
  let catalog: SourceCatalog
  const clusters = setup.parts.includes('clusters')
  const tableNames = [...APP_TABLES, ...(clusters ? ['tags'] : []), ...(setup.major >= 18 ? ['readings'] : [])]

  beforeAll(async () => {
    server = await setup.start()
    if (setup.database !== 'postgres') await createDatabase(server, setup.database)
    await loadFixture(server, setup.database, setup.parts)
    catalog = await withDb(server, setup.database, (sql) => sql.begin('isolation level repeatable read read only', (tx) =>
      readSourceCatalog(tx, { schemas: ['app'], tables: tableNames.map((name) => ({ schema: 'app', name })) })))
  }, 120_000)

  afterAll(async () => {
    await server?.stop()
    if (server?.dir) {
      expect(existsSync(server.dir)).toBe(false)
      expect(await processesIn(server.dir)).toEqual([])
    }
  })

  const table = (name: string) => catalog.tables.find((t) => t.name === name)!
  const column = (tableName: string, name: string) => table(tableName).columns.find((c) => c.name === name)!

  it('lists the tables of a schema with their kinds', async () => {
    const tables = await withDb(server, setup.database, (sql) => listMigrationTables(sql, ['app', 'app_ref']))
    const kinds = Object.fromEntries(tables.map((t) => [`${t.schema}.${t.name}`, t.kind]))
    expect(kinds).toMatchObject({
      'app_ref.countries': 'table', 'app.orders': 'table', 'app.measurements': 'partitioned', 'app.measurements_2026': 'partition',
      'app.vehicles': 'inheritance', 'app.cars': 'inheritance',
      ...(clusters && { 'app.imported': 'foreign', 'app.tags': 'table' }),
    })
    expect(kinds['app.big_orders']).toBeUndefined()
    expect(kinds['app.order_totals']).toBeUndefined()
  })

  it('estimates rows from the last ANALYZE, and has no estimate before one', async () => {
    const estimate = () => withDb(server, setup.database, async (sql) =>
      (await listMigrationTables(sql, ['app_ref'])).find((t) => t.name === 'fresh')!.estimatedRows)
    await withDb(server, setup.database, (sql) => sql.unsafe('CREATE TABLE app_ref.fresh AS SELECT g FROM generate_series(1, 120) g'))
    try {
      expect(await estimate()).toBeNull()
      await withDb(server, setup.database, (sql) => sql.unsafe('ANALYZE app_ref.fresh'))
      expect(await estimate()).toBe(120)
    } finally {
      await withDb(server, setup.database, (sql) => sql.unsafe('DROP TABLE app_ref.fresh'))
    }
  })

  it('reads the server version and the tables in the order asked for', () => {
    expect(Math.floor(catalog.serverVersion / 10000)).toBe(setup.major)
    expect(catalog.tables.map((t) => t.name)).toEqual(tableNames)
    expect(catalog.tables.every((t) => t.kind === 'table')).toBe(true)
    expect(table('events').unlogged).toBe(true)
    expect(table('orders').unlogged).toBe(false)
  })

  it('reads columns: types, defaults, identity, generated, NOT NULL, collations and comments', () => {
    expect(column('customers', 'id')).toMatchObject({ type: 'integer', default: "nextval('customers_id_seq'::regclass)", notNull: true, identity: '' })
    expect(column('customers', 'Full Name')).toMatchObject({ type: 'text', notNull: true, comment: "'Given and family name'" })
    expect(column('customers', 'email')).toMatchObject({ collation: { schema: 'pg_catalog', name: 'C' }, notNull: false })
    expect(column('customers', 'country').type).toBe('character(2)')
    expect(column('customers', 'mood')).toMatchObject({ type: 'mood', typeRef: { schema: 'app', name: 'mood', array: false }, default: "'ok'::mood" })
    expect(column('customers', 'moods')).toMatchObject({ type: 'mood[]', typeRef: { schema: 'app', name: 'mood', array: true } })
    expect(column('customers', 'score').typeRef).toEqual({ schema: 'app', name: 'positive_int', array: false })
    expect(column('customers', 'created').collation).toBeUndefined()
    expect(table('customers').comment).toBe("'People who order; it''s a comment'")

    expect(column('orders', 'id')).toMatchObject({
      type: 'bigint', identity: 'a', notNull: true,
      identitySequence: { name: 'orders_id_seq', type: 'bigint', start: '1000', increment: '2', min: '10', max: '99999999', cache: '3', cycle: true },
    })
    expect(column('orders', 'ref')).toMatchObject({ default: "nextval('shared_seq'::regclass)", notNull: true })
    expect(column('orders', 'amount').type).toBe('numeric(40,10)')
    expect(column('orders', 'total')).toMatchObject({ generated: 's', generation: '(amount * (qty)::numeric)' })
    expect(column('orders', 'total').default).toBeUndefined()
    expect(column('orders', 'note').default).toBe("''::text")
    expect(column('orders', 'total').comment).toBe("'amount × qty'")
    expect(column('bookings', 'id')).toMatchObject({
      identity: 'd', identitySequence: { name: 'bookings_id_seq', type: 'integer', start: '50', increment: '-1', min: '1', max: '50', cache: '1', cycle: false },
    })

    const odd = table('Odd "Names" Here')
    expect(odd.columns.map((c) => c.name)).toEqual(['a"b', 'Space Col', 'UPPER'])
    expect(odd.columns[0].comment).toBe(`'quote "inside"'`)
    expect(odd.columns[2].default).toBe("'X'::text")
  })

  it('reads checks, keys, exclusion constraints and indexes as Postgres prints them, in the table’s schema', () => {
    expect(table('orders').checks).toEqual([{ name: 'orders_amount_check', definition: 'CHECK (amount >= 0::numeric)', validated: true }])
    expect(table('shipments').checks).toEqual([{ name: 'shipments_ref_check', definition: 'CHECK (ref > 100) NOT VALID', validated: false }])
    expect(table('orders').keys).toEqual([
      { name: 'orders_pkey', kind: 'p', definition: 'PRIMARY KEY (id)' },
      { name: 'orders_ref_key', kind: 'u', definition: 'UNIQUE (ref) INCLUDE (qty)' },
    ])
    expect(table('customers').keys).toContainEqual({ name: 'customers_email_key', kind: 'u', definition: 'UNIQUE NULLS NOT DISTINCT (email)' })
    expect(table('bookings').keys).toEqual([{ name: 'bookings_no_overlap', kind: 'x', definition: 'EXCLUDE USING gist (during WITH &&) WHERE (room > 0)' }])
    expect(table('bookings').indexes).toEqual([])
    expect(table('orders').indexes).toEqual([
      { name: 'orders_big', definition: 'CREATE INDEX orders_big ON orders USING btree (amount) WHERE amount > 1000::numeric' },
      { name: 'orders_customer', definition: 'CREATE INDEX orders_customer ON orders USING btree (customer_id) INCLUDE (amount)' },
      { name: 'orders_note', definition: 'CREATE INDEX orders_note ON orders USING btree (note DESC)' },
    ])
    expect(table('customers').indexes).toEqual([
      { name: 'customers_lower_email', definition: 'CREATE INDEX customers_lower_email ON customers USING btree (lower(email))' },
      { name: 'customers_name_pattern', definition: 'CREATE INDEX customers_name_pattern ON customers USING btree ("Full Name" text_pattern_ops)' },
    ])
  })

  it('reads foreign keys as fields', () => {
    const fk = (tableName: string, name: string) => table(tableName).foreignKeys.find((f) => f.name === name)
    const base = { onUpdate: 'a', onDelete: 'a', match: 's', deferrable: false, deferred: false, validated: true, deleteSetColumns: [], enforced: true }
    expect(fk('customers', 'customers_country_fkey')).toEqual({
      ...base, name: 'customers_country_fkey', columns: ['country'], refSchema: 'app_ref', refTable: 'countries', refColumns: ['code'], onUpdate: 'c',
    })
    expect(fk('employees', 'employees_manager_id_fkey')).toMatchObject({ refSchema: 'app', refTable: 'employees', onDelete: 'n' })
    expect(fk('orders', 'orders_customer_id_fkey')).toMatchObject({ refTable: 'customers', onDelete: 'c' })
    expect(fk('orders', 'orders_ship_to_fkey')).toMatchObject({ refSchema: 'app_ref', validated: false })
    expect(fk('order_lines', 'order_lines_order_fkey')).toMatchObject({ deferrable: true, deferred: true })
    expect(fk('shipments', 'shipments_line_fkey')).toMatchObject({ columns: ['order_id', 'line'], refColumns: ['order_id', 'line'], match: 'f', onDelete: 'c' })
    expect(fk('returns', 'returns_line_fkey')).toMatchObject({ onDelete: 'n', deleteSetColumns: ['line'] })
  })

  it('reads the sequences the tables own or name, with their values', () => {
    const sequences = Object.fromEntries(catalog.sequences.map((s) => [s.name, s]))
    expect(Object.keys(sequences)).toEqual(['bookings_id_seq', 'customers_id_seq', 'events_id_seq', 'orders_id_seq', 'shared_seq', 'shipments_id_seq'])
    expect(sequences.orders_id_seq).toMatchObject({ identity: true, ownedBy: { table: 'orders', column: 'id' }, lastValue: '1802', isCalled: true, start: '1000' })
    expect(sequences.customers_id_seq.identity).toBeUndefined()
    expect(sequences.customers_id_seq).toMatchObject({ schema: 'app', ownedBy: { table: 'customers', column: 'id' }, lastValue: '300', isCalled: true, type: 'integer' })
    expect(sequences.shared_seq).toMatchObject({ type: 'bigint', start: '100', increment: '5', lastValue: '2760', isCalled: true, cycle: false })
    expect(sequences.shared_seq.ownedBy).toBeUndefined()
    expect(sequences.shipments_id_seq).toMatchObject({ ownedBy: { table: 'shipments', column: 'id' }, lastValue: '133' })
    expect(table('orders').sequences).toEqual(['app.orders_id_seq', 'app.shared_seq'])
    expect(table('shipments').sequences).toEqual(['app.shared_seq', 'app.shipments_id_seq'])
    expect(catalog.requiredSequences).toEqual([])
  })

  it('reads the enums and domains the columns use, through arrays and domains', () => {
    expect(catalog.types).toEqual([
      { kind: 'domain', schema: 'app', name: 'cheerful', baseType: 'mood', baseRef: { schema: 'app', name: 'mood', array: false }, notNull: false,
        checks: [{ name: 'cheerful_not_sad', definition: "CHECK (VALUE <> 'sad'::mood)", validated: true }] },
      { kind: 'enum', schema: 'app', name: 'mood', labels: ["'sad'", "'ok'", "'happy'", `'it''s "fine"'`] },
      { kind: 'domain', schema: 'app', name: 'positive_int', baseType: 'integer', default: '1', notNull: true,
        checks: [{ name: 'positive_int_check', definition: 'CHECK (VALUE > 0)', validated: true }] },
    ])
    expect(catalog.requiredTypes).toEqual(clusters ? [{ schema: 'public', name: 'citext', extension: 'citext', usedBy: [{ schema: 'app', table: 'tags', column: 'label' }] }] : [])
  })

  it('counts what isn’t copied', () => {
    expect(catalog.notCopied).toEqual({
      views: 1, materializedViews: 1, functions: 2, procedures: 1, triggers: 1, rules: 1, policies: 1, sequences: 1, types: 1, storageSettings: 1,
    })
  })

  it.runIf(setup.major >= 18)('reads virtual generated columns and NOT NULL constraints’ names', () => {
    expect(column('readings', 'fahrenheit')).toMatchObject({ generated: 'v', generation: '(((celsius * (9)::numeric) / (5)::numeric) + (32)::numeric)' })
    expect(column('readings', 'celsius')).toMatchObject({ notNull: true, notNullName: 'readings_celsius_required', notNullValidated: true })
    expect(column('orders', 'customer_id').notNullName).toBe('orders_customer_id_not_null')
  })

  it.runIf(setup.major < 18)('has no NOT NULL constraint names before 18', () => {
    expect(column('orders', 'customer_id').notNullName).toBeUndefined()
  })

  it('reads the target: schemas, tables with their columns, types, sequences and foreign keys', async () => {
    const target = await withDb(server, setup.database, (sql) => sql.begin((tx) => readTargetCatalog(tx, {
      schemas: ['app', 'missing'],
      tables: [{ schema: 'app_ref', name: 'countries' }, { schema: 'app_ref', name: 'nothing' }],
      types: [{ schema: 'app', name: 'mood' }, { schema: 'public', name: 'nothing' }],
      sequences: [{ schema: 'app', name: 'shared_seq' }, { schema: 'app', name: 'mood' }],
    })))
    expect(target.schemas).toEqual(['app'])
    expect(target.tables.find((t) => t.schema === 'app_ref')!.name).toBe('countries')
    expect(target.tables.find((t) => t.name === 'big_orders')!.kind).toBe('v')
    const orders = target.tables.find((t) => t.name === 'orders')!
    expect(orders.columns.find((c) => c.name === 'id')).toEqual({ name: 'id', type: 'bigint', identity: 'a', generated: '', key: true })
    expect(orders.columns.find((c) => c.name === 'total')!.generated).toBe('s')
    expect(orders.ownedSequences).toEqual(['app.orders_id_seq'])
    expect(target.tables.find((t) => t.name === 'customers')!.ownedSequences).toEqual(['app.customers_id_seq'])
    expect(target.types).toEqual([{ schema: 'app', name: 'mood' }])
    expect(target.sequences).toEqual([{ schema: 'app', name: 'shared_seq' }])
    expect(target.foreignKeys).toContainEqual({ name: 'orders_customer_id_fkey', schema: 'app', table: 'orders', refSchema: 'app', refTable: 'customers', onDelete: 'c' })
    expect(target.foreignKeys).toContainEqual({ name: 'customers_country_fkey', schema: 'app', table: 'customers', refSchema: 'app_ref', refTable: 'countries', onDelete: 'a' })
  })
})
