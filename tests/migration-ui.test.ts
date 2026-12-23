import { describe, expect, it } from 'vitest'
import {
  ACTION_LABELS, cancelledText, completionText, durationText, notCopiedText, connectionLabel, defaultTargetSchema, effectiveAction, existingActions, failureTitle, filterTables,
  isSameDatabase, progressText, schemaCheckState, setSelected, swapSides, tableKey, targetSchemaOf, targetSchemaProblem, unsupportedReason,
  type MigrationTableEntry, type SchemaChoice,
} from '../src/lib/migration'

const t = (schema: string, name: string, kind = 'table', estimatedRows?: number): MigrationTableEntry => ({ schema, name, kind, estimatedRows })

const tables = [
  t('public', 'customers', 'table', 300),
  t('public', 'orders', 'table', 400),
  t('public', 'measurements', 'partitioned'),
  t('public', 'measurements_2026', 'partition', 12),
  t('app', 'customers', 'table', 5),
  t('app', 'remote', 'foreign'),
]

describe('the table selection', () => {
  it('starts with nothing selected', () => {
    for (const schema of ['public', 'app']) expect(schemaCheckState(tables, new Set(), schema)).toBe('unchecked')
  })

  it('keys tables by schema and name, without ambiguity', () => {
    expect(tableKey('a.b', 'c')).not.toBe(tableKey('a', 'b.c'))
    expect(tableKey('public', 'orders')).toBe(tableKey('public', 'orders'))
  })

  it("a schema's checkbox selects its tables, and is mixed after one is cleared", () => {
    let selected = setSelected(new Set(), tables.filter((x) => x.schema === 'public'), true)
    expect([...selected].sort()).toEqual([tableKey('public', 'customers'), tableKey('public', 'orders')].sort())
    expect(schemaCheckState(tables, selected, 'public')).toBe('checked')
    expect(schemaCheckState(tables, selected, 'app')).toBe('unchecked')
    selected = setSelected(selected, [tables[1]], false)
    expect(schemaCheckState(tables, selected, 'public')).toBe('mixed')
    selected = setSelected(selected, tables.filter((x) => x.schema === 'public'), false)
    expect(schemaCheckState(tables, selected, 'public')).toBe('unchecked')
  })

  it('never selects an unsupported table, and says why', () => {
    const selected = setSelected(new Set(), tables, true)
    expect(selected.has(tableKey('public', 'measurements'))).toBe(false)
    expect(selected.has(tableKey('app', 'remote'))).toBe(false)
    expect(selected.size).toBe(3)
    expect(unsupportedReason('table')).toBeUndefined()
    expect(unsupportedReason('partitioned')).toBe("is partitioned; partitioned tables aren't copied")
    expect(unsupportedReason('partition')).toBe("is a partition; partitions aren't copied")
    expect(unsupportedReason('inheritance')).toBe("is in an inheritance tree; such tables aren't copied")
    expect(unsupportedReason('foreign')).toBe("is a foreign table; foreign tables aren't copied")
  })

  it('a schema with only unsupported tables stays unchecked', () => {
    const only = [t('x', 'p', 'partitioned')]
    expect(schemaCheckState(only, setSelected(new Set(), only, true), 'x')).toBe('unchecked')
  })

  it('filters by name or schema.name, ignoring case', () => {
    expect(filterTables(tables, '').length).toBe(tables.length)
    expect(filterTables(tables, 'CUST').map((x) => tableKey(x.schema, x.name)))
      .toEqual([tableKey('public', 'customers'), tableKey('app', 'customers')])
    expect(filterTables(tables, 'app.c').map((x) => x.name)).toEqual(['customers'])
    expect(filterTables(tables, '  orders ').map((x) => x.name)).toEqual(['orders'])
  })

  it('Select All and Deselect All act on the tables the filter shows', () => {
    const shown = filterTables(tables, 'customers')
    let selected = setSelected(new Set([tableKey('public', 'orders')]), shown, true)
    expect(selected.size).toBe(3)
    selected = setSelected(selected, shown, false)
    expect([...selected]).toEqual([tableKey('public', 'orders')])
  })
})

describe('the target schema', () => {
  const a = { id: 'a', host: 'localhost', port: 5432, database: 'app' }
  it('is the same name by default, and <schema>_copy in the same database', () => {
    expect(defaultTargetSchema('public', false)).toBe('public')
    expect(defaultTargetSchema('public', true)).toBe('public_copy')
    expect(targetSchemaOf({ source: 'public' }, true)).toBe('public_copy')
    expect(targetSchemaOf({ source: 'public', target: 'staging' }, true)).toBe('staging')
  })

  it('knows the same database by connection, or by host, port and database', () => {
    expect(isSameDatabase(a, a)).toBe(true)
    expect(isSameDatabase(a, { ...a, id: 'b' })).toBe(true)
    expect(isSameDatabase(a, { ...a, id: 'b', database: 'other' })).toBe(false)
    expect(isSameDatabase(a, { ...a, id: 'b', port: 5433 })).toBe(false)
    expect(isSameDatabase(a, undefined)).toBe(false)
  })

  it('says to choose another target schema in the same database', () => {
    expect(targetSchemaProblem('public', 'public', true)).toBe('Choose another target schema, such as public_copy')
    expect(targetSchemaProblem('public', 'public', false)).toBe('')
    expect(targetSchemaProblem('public', 'public_copy', true)).toBe('')
    expect(targetSchemaProblem('public', '  ', false)).toBe('Choose a target schema')
  })
})

describe('Swap', () => {
  it('exchanges the connections and each schema with its target', () => {
    const schemas: SchemaChoice[] = [{ source: 'public' }, { source: 'app', target: 'app2' }]
    expect(swapSides({ sourceId: 's', targetId: 't', schemas }, false)).toEqual({
      sourceId: 't',
      targetId: 's',
      schemas: [{ source: 'public', target: 'public' }, { source: 'app2', target: 'app' }],
    })
    expect(swapSides({ sourceId: 's', targetId: 's', schemas: [{ source: 'public' }] }, true).schemas)
      .toEqual([{ source: 'public_copy', target: 'public' }])
  })
})

describe('the actions', () => {
  it("each mode offers the spec's actions", () => {
    expect(existingActions(true, true)).toEqual(['skip', 'append', 'replace', 'recreate'])
    expect(existingActions(true, false)).toEqual(['skip', 'recreate'])
    expect(existingActions(false, true)).toEqual(['skip', 'append', 'replace'])
    expect(existingActions(false, false)).toEqual(['skip'])
    expect(ACTION_LABELS).toEqual({ skip: 'Skip', append: 'Append', replace: 'Replace rows', recreate: 'Drop and recreate' })
  })

  it("a table's own action holds while the mode offers it; otherwise the default applies", () => {
    expect(effectiveAction('append', 'skip', true, true)).toBe('append')
    expect(effectiveAction(undefined, 'replace', true, true)).toBe('replace')
    expect(effectiveAction('append', 'recreate', true, false)).toBe('recreate')
    expect(effectiveAction('recreate', 'recreate', false, true)).toBe('skip')
  })
})

describe('the notices', () => {
  const settings = { name: 'x', serverId: 's1', serverName: 'Local 16', database: 'app' }
  it('names the target by server and database, or by connection', () => {
    expect(connectionLabel(settings)).toBe('Local 16 / app')
    expect(connectionLabel({ name: 'Production', serverId: '', serverName: '', database: 'app' })).toBe('Production')
  })

  it('shows the progress', () => {
    expect(progressText('Local 16 / app', { table: 3, tables: 12, current: 'public.orders', totalRows: 1_204_331 }))
      .toBe('Migrating to Local 16 / app: table 3 of 12 (public.orders), 1,204,331 rows')
    expect(progressText('T', { table: 1, tables: 1, current: 'public.a', totalRows: 1 })).toBe('Migrating to T: table 1 of 1 (public.a), 1 row')
  })

  it('shows the result', () => {
    const ok = { action: 'create', error: '', skipReason: '' }
    const results = [...Array(12)].map(() => ok)
    expect(completionText('Local 16 / app', [...results, { action: 'skip', error: '', skipReason: 'exists' }], 4_021_551, 0))
      .toBe('Migrated 12 tables, 4,021,551 rows to Local 16 / app')
    expect(completionText('T', [ok], 1, 0)).toBe('Migrated 1 table, 1 row to T')
    const failed = [...results.slice(0, 10), { ...ok, error: 'x' }, { ...ok, error: 'y' }]
    expect(completionText('T', failed, 10, 2)).toBe('Migrated 10 of 12 tables; 2 failed')
    expect(cancelledText('T')).toEqual({ title: 'Migration to T cancelled', description: 'Nothing was changed' })
    expect(failureTitle('T')).toBe("Couldn't migrate to T")
  })
})

describe('Review and Details', () => {
  const none = { views: 0, materializedViews: 0, functions: 0, procedures: 0, triggers: 0, rules: 0, policies: 0, sequences: 0, types: 0, storageSettings: 0 }
  it('counts what is not copied', () => {
    expect(notCopiedText(none)).toBe('')
    expect(notCopiedText({ ...none, views: 1, materializedViews: 1, functions: 2, procedures: 1, triggers: 1, rules: 1, policies: 2, sequences: 1, types: 2, storageSettings: 1 }))
      .toBe('1 view, 1 materialized view, 2 functions, 1 procedure, 1 trigger, 1 rule, 2 policies, 1 sequence, 2 types, the storage settings of 1 table')
  })

  it('shows times', () => {
    expect(durationText(0)).toBe('0 ms')
    expect(durationText(950)).toBe('950 ms')
    expect(durationText(1234)).toBe('1.2 s')
    expect(durationText(125_000)).toBe('2 min 5 s')
  })
})
