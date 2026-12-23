// The plan of a data migration (SPEC-data-migration.md): from both catalogs and the request,
// each table's action, what comes with the tables (types, sequences, foreign keys made or
// skipped), problems that stop the run, warnings, and the order the run follows. Review shows
// it, and the run plans again inside its transactions and follows it.
import { parseSql } from '../../../src/lib/sql/core'
import {
  columnLabel, qualifiedKey, type ColumnName, type NotCopied, type QualifiedName, type SourceCatalog, type SourceSequence, type SourceTable,
  type TargetCatalog, type TargetLookups,
} from './catalog'
import {
  createSchema, createSequence, createTable, createType, foreignKey, mapSchema, orderTypes, postData, qualified, sequenceOwnedBy,
  setSequenceValue, tableComments, type DdlContext, type Statement,
} from './ddl'

export type ExistingAction = 'skip' | 'append' | 'replace' | 'recreate'
export type TableAction = 'create' | ExistingAction

export interface MigrationRequest {
  schemaMap: { source: string; target: string }[]
  tables: (QualifiedName & { action: ExistingAction })[] // action: what to do when it exists in the target
  copyStructure: boolean
  copyData: boolean
  continueOnError: boolean
}

export interface PlannedTable extends QualifiedName {
  targetSchema: string
  action: TableAction
  exists: boolean
  skipReason?: string
  createSql?: string // CREATE TABLE, for create and recreate
  columns: string[] // the source columns whose values are copied
  problems: string[]
  warnings: string[]
}

export interface PlannedForeignKey {
  table: number // the planned table it belongs to
  name: string
  references: string // the target table, schema.name
  made: boolean
  reason?: string // why it is skipped
  referencedTable?: number // the planned table it references, when copied in this run
}

// What the run does, in order. A unit runs in a savepoint of its own; a load copies one
// table's rows.
export type Operation =
  | { kind: 'statement'; statement: Statement; table?: number } // table: in a group, the one it works on
  | { kind: 'load'; table: number }

export interface Unit {
  tables: number[]
  operations: Operation[]
}

export interface SequenceValue {
  sequence: SourceSequence
  setval: { sql: string; params: string[] }
  forwardOnly: boolean // the target had it: it only moves ahead
  tables: number[] // the tables that use it; it isn't set when they all failed
  createdBy?: number // made inside this table's unit (after a drop)
}

export interface MigrationPlan {
  tables: PlannedTable[]
  schemas: string[] // target schemas created
  types: string[] // target types created, schema.name
  sequences: string[] // target sequences created, schema.name
  foreignKeys: PlannedForeignKey[]
  notCopied: NotCopied
  problems: string[] // all of them, the tables' included
  warnings: string[] // all of them, the tables' included
  needsDdl: boolean
  prelude: Statement[]
  units: Unit[]
  foreignKeyStatements: { foreignKey: number; statement: Statement }[]
  sequenceValues: SequenceValue[]
}

export interface PlanOptions {
  sameDatabase: boolean
  targetPermissions?: Set<string> // undefined: not checked here
}

const ACTION_NAMES: Record<ExistingAction, string> = { skip: 'Skip', append: 'Append', replace: 'Replace rows', recreate: 'Drop and recreate' }

// The actions a mode offers for a table that already exists (the spec's table).
export function existingActions(copyStructure: boolean, copyData: boolean): ExistingAction[] {
  if (copyStructure && copyData) return ['skip', 'append', 'replace', 'recreate']
  if (copyStructure) return ['skip', 'recreate']
  return copyData ? ['skip', 'append', 'replace'] : ['skip']
}

const KIND_PROBLEMS: Record<string, string> = {
  partitioned: "is partitioned; partitioned tables aren't copied",
  partition: "is a partition; partitions aren't copied",
  inheritance: "is in an inheritance tree; such tables aren't copied",
  foreign: "is a foreign table; foreign tables aren't copied",
}

const RELATION_KINDS: Record<string, string> = { v: 'a view', m: 'a materialized view', f: 'a foreign table' }

const schemaMapOf = (request: MigrationRequest) => new Map(request.schemaMap.map((m) => [m.source, m.target]))

// What readTargetCatalog must look for: the target schemas, and the target names of the types,
// sequences and referenced tables the source's tables use.
export function targetLookups(source: SourceCatalog, request: MigrationRequest): TargetLookups {
  const map = schemaMapOf(request)
  const mapped = (name: QualifiedName) => ({ schema: map.get(name.schema) ?? name.schema, name: name.name })
  return {
    schemas: [...new Set(map.values())],
    tables: source.tables.flatMap((t) => t.foreignKeys.filter((fk) => !map.has(fk.refSchema)).map((fk) => ({ schema: fk.refSchema, name: fk.refTable }))),
    types: [...source.types, ...source.requiredTypes].map(mapped),
    sequences: [...source.sequences, ...source.requiredSequences].map(mapped),
  }
}

// ---- Expressions that name a copied schema

// The schema names in an expression's qualified function, type, operator, relation,
// operator class and collation names, found in its parse tree.
function schemasNamed(node: unknown, found: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) schemasNamed(item, found)
    return
  }
  if (!node || typeof node !== 'object') return
  const object = node as Record<string, unknown>
  const qualifier = (names: unknown) => {
    if (!Array.isArray(names) || names.length < 2) return
    const schema = (names[names.length - 2] as { String?: { sval?: string } }).String?.sval
    if (schema) found.add(schema)
  }
  for (const [key, value] of Object.entries(object)) {
    if (key === 'FuncCall') qualifier((value as { funcname?: unknown }).funcname)
    else if (key === 'typeName' || key === 'TypeName') qualifier((value as { names?: unknown }).names)
    else if (key === 'A_Expr') qualifier((value as { name?: unknown }).name)
    else if (key === 'opclass' || key === 'collname') qualifier(value)
    else if ((key === 'RangeVar' || key === 'relation') && value && typeof value === 'object') {
      const schema = (value as { schemaname?: string }).schemaname
      if (schema) found.add(schema)
    }
    schemasNamed(value, found)
  }
}

async function namedSchemas(sql: string): Promise<Set<string>> {
  const found = new Set<string>()
  try {
    schemasNamed((await parseSql(sql)).raw.stmts, found)
  } catch {
    // Postgres printed it, so it parses; if it ever doesn't, there's nothing to warn about.
  }
  return found
}

// Each expression of a created table (or of a type it uses) that names a renamed source
// schema keeps that name in the copy.
async function expressionWarnings(table: SourceTable, renamed: Map<string, string>): Promise<string[]> {
  const label = `${table.schema}.${table.name}`
  const pieces: { what: string; sql: string }[] = [
    ...table.columns.filter((c) => c.default !== undefined).map((c) => ({ what: `The default of ${label}.${c.name}`, sql: `SELECT ${c.default}` })),
    ...table.columns.filter((c) => c.generation !== undefined).map((c) => ({ what: `The expression of ${label}.${c.name}`, sql: `SELECT ${c.generation}` })),
    ...[...table.checks, ...table.keys].map((c) => ({ what: `Constraint ${c.name} of ${label}`, sql: `ALTER TABLE t ADD CONSTRAINT c ${c.definition}` })),
    ...table.indexes.map((i) => ({ what: `Index ${i.name} of ${label}`, sql: i.definition })),
  ]
  const warnings: string[] = []
  for (const piece of pieces) {
    for (const schema of await namedSchemas(piece.sql)) {
      if (renamed.has(schema)) warnings.push(`${piece.what} names schema ${schema}, so the copy still uses ${schema}, not ${renamed.get(schema)}`)
    }
  }
  for (const key of table.sequences) {
    const [schema] = key.split('.')
    if (schema !== table.schema && renamed.has(schema)) warnings.push(`A default of ${label} uses sequence ${key}, so the copy still uses it, not one in ${renamed.get(schema)}`)
  }
  return warnings
}

// ---- Order

// Tables in an order where each comes after those it refers to (parents first). Returns
// undefined when some of them refer to each other in a cycle; a table referring to itself
// isn't one.
function parentsFirst(keys: string[], edges: { from: string; to: string }[]): string[] | undefined {
  const ordered: string[] = []
  const pending = [...keys]
  while (pending.length > 0) {
    const index = pending.findIndex((key) => !edges.some((e) => e.from === key && e.to !== key && pending.includes(e.to)))
    if (index === -1) return undefined
    ordered.push(...pending.splice(index, 1))
  }
  return ordered
}

// Tables linked by foreign keys, as groups (the connected parts), each in the order of `keys`.
function linkedGroups(keys: string[], edges: { from: string; to: string }[]): string[][] {
  const group = new Map(keys.map((key) => [key, key]))
  const find = (key: string): string => (group.get(key) === key ? key : find(group.get(key)!))
  for (const e of edges) group.set(find(e.from), find(e.to))
  const groups = new Map<string, string[]>()
  for (const key of keys) groups.set(find(key), [...(groups.get(find(key)) ?? []), key])
  return [...groups.values()]
}

// ---- The plan

export async function planMigration(source: SourceCatalog, target: TargetCatalog, request: MigrationRequest, options: PlanOptions): Promise<MigrationPlan> {
  const map = schemaMapOf(request)
  const ctx: DdlContext = { schemaMap: map, targetVersion: target.serverVersion }
  const problems: string[] = []
  const warnings: string[] = []
  const targetTables = new Map(target.tables.map((t) => [qualifiedKey(t), t]))
  const targetTypes = new Set(target.types.map(qualifiedKey))
  const targetSequences = new Set(target.sequences.map(qualifiedKey))
  const mappedKey = (name: QualifiedName) => `${mapSchema(ctx, name.schema)}.${name.name}`
  const renamed = new Map([...map].filter(([from, to]) => from !== to))

  if (!request.copyStructure && !request.copyData) problems.push('Choose Structure, Data or both')
  if (request.tables.length === 0) problems.push('Choose at least one table')
  for (const [from, to] of map) {
    if (!to.trim()) problems.push(`Choose a target schema for ${from}`)
    else if (options.sameDatabase && map.has(to)) {
      problems.push(from === to
        ? `${from} can't be copied onto itself. Choose another target schema, such as ${from}_copy`
        : `${to} is copied from in this run, so it can't be a target in the same database. Choose another target schema for ${from}`)
    }
  }

  // ---- Each table's action
  const offered = existingActions(request.copyStructure, request.copyData)
  const sourceTables: SourceTable[] = []
  const tables: PlannedTable[] = []
  const targetOf = new Map<string, number>()
  for (const wanted of request.tables) {
    const table = source.tables.find((t) => t.schema === wanted.schema && t.name === wanted.name)
    if (!table) throw new Error(`There is no table ${wanted.schema}.${wanted.name}`)
    const label = `${table.schema}.${table.name}`
    const targetSchema = map.get(table.schema)
    const planned: PlannedTable = {
      schema: table.schema, name: table.name, targetSchema: targetSchema ?? '', action: 'skip', exists: false, columns: [], problems: [], warnings: [],
    }
    sourceTables.push(table)
    tables.push(planned)
    if (targetSchema === undefined) {
      planned.problems.push(`${label}'s schema isn't chosen`)
      continue
    }
    const targetLabel = `${targetSchema}.${table.name}`
    if (targetOf.has(targetLabel)) planned.problems.push(`${label} and ${qualifiedKey(tables[targetOf.get(targetLabel)!])} would both be copied to ${targetLabel}`)
    targetOf.set(targetLabel, tables.length - 1)
    if (table.kind !== 'table') {
      planned.problems.push(`${label} ${KIND_PROBLEMS[table.kind]}`)
      continue
    }
    const existing = targetTables.get(targetLabel)
    planned.exists = existing !== undefined
    if (!existing) {
      if (request.copyStructure) planned.action = 'create'
      else planned.skipReason = `${targetLabel} isn't in the target`
    } else {
      planned.action = wanted.action
      if (!offered.includes(wanted.action)) {
        planned.problems.push(`${ACTION_NAMES[wanted.action]} isn't available for ${label} with ${request.copyStructure ? 'Structure only' : 'Data only'}`)
      } else if (wanted.action === 'skip') {
        planned.skipReason = `${targetLabel} exists in the target`
      } else if (!['r', 'p'].includes(existing.kind)) {
        planned.problems.push(`${targetLabel} is ${RELATION_KINDS[existing.kind] ?? 'not a table'} in the target`)
      }
    }
    if (planned.action === 'create' || planned.action === 'recreate') {
      planned.createSql = createTable(ctx, table).sql
      planned.columns = table.columns.filter((c) => !c.generated).map((c) => c.name)
    } else if ((planned.action === 'append' || planned.action === 'replace') && planned.problems.length === 0) {
      for (const column of table.columns) {
        const found = existing!.columns.find((c) => c.name === column.name)
        if (!found) planned.problems.push(`${targetLabel} in the target has no column "${column.name}"`)
        else if (found.generated) planned.warnings.push(`${targetLabel}.${column.name} is generated in the target, so its values aren't copied`)
        else planned.columns.push(column.name)
      }
    }
  }
  const copied = (i: number) => tables[i].action !== 'skip' && tables[i].problems.length === 0
  const indexOf = (name: QualifiedName) => tables.findIndex((t) => t.schema === name.schema && t.name === name.name)
  const created = tables.map((_, i) => i).filter((i) => copied(i) && ['create', 'recreate'].includes(tables[i].action))
  const existingLoads = tables.map((_, i) => i).filter((i) => copied(i) && ['append', 'replace'].includes(tables[i].action))
  if (request.tables.length > 0 && tables.every((t) => t.action === 'skip') && tables.every((t) => t.problems.length === 0)) {
    problems.push('Nothing would be copied: every chosen table is skipped')
  }

  // ---- Types and sequences that come with the created tables
  const sourceTypes = new Map(source.types.map((type) => [qualifiedKey(type), type]))
  const neededTypes = new Set<string>()
  const needType = (key: string) => {
    const type = sourceTypes.get(key)
    if (!type || neededTypes.has(key)) return
    neededTypes.add(key)
    if (type.kind === 'domain' && type.baseRef) needType(qualifiedKey(type.baseRef))
  }
  const createdTable = (use: ColumnName) => created.find((i) => tables[i].schema === use.schema && tables[i].name === use.table)
  for (const i of created) for (const column of sourceTables[i].columns) if (column.typeRef) needType(qualifiedKey(column.typeRef))
  for (const requirement of source.requiredTypes) {
    const use = requirement.usedBy.find((u) => createdTable(u) !== undefined)
    if (!use || targetTypes.has(mappedKey(requirement))) continue
    tables[createdTable(use)!].problems.push(requirement.extension
      ? `${columnLabel(use)} uses type ${requirement.name}, from extension ${requirement.extension}, which the target database doesn't have. Run CREATE EXTENSION ${requirement.extension} there first`
      : `${columnLabel(use)} uses type ${mappedKey(requirement)}, which the target database doesn't have`)
  }
  for (const requirement of source.requiredSequences) {
    const use = requirement.usedBy.find((u) => createdTable(u) !== undefined)
    if (!use || targetSequences.has(qualifiedKey(requirement))) continue
    tables[createdTable(use)!].problems.push(`The default of ${columnLabel(use)} uses sequence ${qualifiedKey(requirement)}, which the target database doesn't have`)
  }
  const typesToCreate = orderTypes(source.types.filter((type) => neededTypes.has(qualifiedKey(type)) && !targetTypes.has(mappedKey(type))))

  const sourceSequences = new Map(source.sequences.map((s) => [qualifiedKey(s), s]))
  // A recreated table's DROP takes its own sequences with it: they are made again in its unit.
  const droppedWith = new Map<string, number>()
  for (const i of created.filter((i) => tables[i].action === 'recreate')) {
    for (const key of targetTables.get(`${tables[i].targetSchema}.${tables[i].name}`)!.ownedSequences) droppedWith.set(key, i)
  }
  const sequencesToCreate = new Map<string, SourceSequence>() // by source key, made in the prelude
  const sequencesInUnit = new Map<number, SourceSequence[]>()
  for (const i of created) {
    for (const key of sourceTables[i].sequences) {
      const sequence = sourceSequences.get(key)!
      if (sequence.identity || sequencesToCreate.has(key)) continue
      const dropper = droppedWith.get(mappedKey(sequence))
      if (dropper !== undefined) {
        if (!sequencesInUnit.get(dropper)?.includes(sequence)) sequencesInUnit.set(dropper, [...(sequencesInUnit.get(dropper) ?? []), sequence])
      } else if (!targetSequences.has(mappedKey(sequence))) {
        sequencesToCreate.set(key, sequence)
      }
    }
  }
  const madeInRun = (sequence: SourceSequence) => sequencesToCreate.has(qualifiedKey(sequence))
    || [...sequencesInUnit.values()].some((list) => list.includes(sequence))

  // ---- Foreign keys of the created tables
  const foreignKeys: PlannedForeignKey[] = []
  const foreignKeyStatements: MigrationPlan['foreignKeyStatements'] = []
  if (request.copyStructure) {
    for (const i of created) {
      const table = sourceTables[i]
      for (const fk of table.foreignKeys) {
        const ref = { schema: fk.refSchema, name: fk.refTable }
        const references = mappedKey(ref)
        const referenced = indexOf(ref)
        const planned: PlannedForeignKey = { table: i, name: fk.name, references, made: true }
        if (referenced !== -1 && copied(referenced)) planned.referencedTable = referenced
        else if (!targetTables.has(references)) {
          planned.made = false
          planned.reason = `${references} isn't copied and isn't in the target`
        }
        foreignKeys.push(planned)
        if (planned.made) foreignKeyStatements.push({ foreignKey: foreignKeys.length - 1, statement: foreignKey(ctx, table, fk) })
      }
    }
  }

  // ---- Order and warnings
  const targetKey = (i: number) => `${tables[i].targetSchema}.${tables[i].name}`
  const edgesAmong = (indexes: number[]) => {
    const keys = new Set(indexes.map(targetKey))
    return target.foreignKeys
      .map((fk) => ({ from: `${fk.schema}.${fk.table}`, to: `${fk.refSchema}.${fk.refTable}` }))
      .filter((e) => keys.has(e.from) && keys.has(e.to))
  }
  const byKey = (key: string) => tables.findIndex((_, i) => targetKey(i) === key)

  // New and recreated tables first, recreated children before their parents: DROP has no CASCADE.
  const recreated = created.filter((i) => tables[i].action === 'recreate')
  const dropOrder = parentsFirst(recreated.map(targetKey), edgesAmong(recreated))?.reverse()
  if (!dropOrder) {
    problems.push(`${recreated.map(targetKey).join(', ')} refer to each other in the target, so none can be dropped first. Choose another action for one of them`)
  }
  const createOrder = [...created.filter((i) => tables[i].action === 'create'), ...(dropOrder ?? []).map(byKey)]

  // Existing tables keep their foreign keys while they load: parents first, and Replace rows
  // deletes children first. Tables linked by foreign keys share a savepoint.
  const groups: { order: number[]; deleteOrder: number[] }[] = []
  for (const group of linkedGroups(existingLoads.map(targetKey), edgesAmong(existingLoads))) {
    const indexes = group.map(byKey)
    const order = parentsFirst(group, edgesAmong(indexes))
    if (!order) {
      problems.push(`${group.join(', ')} refer to each other in the target, so none can be loaded first. Choose Drop and recreate for one, or deselect one`)
      continue
    }
    groups.push({ order: order.map(byKey), deleteOrder: [...order].reverse().map(byKey).filter((i) => tables[i].action === 'replace') })
  }

  for (const [i, table] of tables.entries()) {
    const key = targetKey(i)
    if (table.action === 'replace') {
      table.warnings.push(`Replace rows locks ${key}: updates and deletes of its rows wait until the run ends`)
      for (const fk of target.foreignKeys) {
        const from = `${fk.schema}.${fk.table}`
        if (`${fk.refSchema}.${fk.refTable}` === key && fk.onDelete === 'c' && from !== key && !existingLoads.concat(created).some((j) => targetKey(j) === from)) {
          table.warnings.push(`Replacing the rows of ${key} also deletes the rows of ${from} that refer to them (ON DELETE CASCADE)`)
        }
      }
    }
    if (table.action === 'recreate') table.warnings.push(`Drop and recreate locks ${key}: every read and write of it waits until the run ends`)
    if ((table.action === 'append' || table.action === 'replace')
      && target.foreignKeys.some((fk) => `${fk.schema}.${fk.table}` === key && `${fk.refSchema}.${fk.refTable}` === key)) {
      table.warnings.push(`${key} refers to itself: a row that refers to a row of a later batch fails. Drop and recreate avoids that`)
    }
  }
  if (renamed.size > 0) {
    for (const i of created) tables[i].warnings.push(...await expressionWarnings(sourceTables[i], renamed))
    for (const type of typesToCreate) {
      if (type.kind !== 'domain') continue
      for (const piece of [...(type.default !== undefined ? [`SELECT ${type.default}`] : []), ...type.checks.map((c) => `ALTER DOMAIN d ADD CONSTRAINT c ${c.definition}`)]) {
        for (const schema of await namedSchemas(piece)) {
          if (renamed.has(schema)) warnings.push(`Domain ${qualifiedKey(type)} names schema ${schema}, so the copy still uses ${schema}, not ${renamed.get(schema)}`)
        }
      }
    }
  }

  // ---- What the run does
  const usedTargetSchemas = new Set(created.map((i) => tables[i].targetSchema))
  for (const type of typesToCreate) usedTargetSchemas.add(mapSchema(ctx, type.schema))
  for (const sequence of sequencesToCreate.values()) usedTargetSchemas.add(mapSchema(ctx, sequence.schema))
  const schemasToCreate = [...usedTargetSchemas].filter((schema) => !target.schemas.includes(schema)).sort()
  const prelude: Statement[] = [
    ...schemasToCreate.map(createSchema),
    ...typesToCreate.flatMap((type) => createType(ctx, type)),
    ...[...sequencesToCreate.values()].map((sequence) => createSequence(ctx, sequence)),
  ]

  const units: Unit[] = []
  for (const i of createOrder) {
    const table = sourceTables[i]
    const statement = (s: Statement): Operation => ({ kind: 'statement', statement: s })
    const owned = source.sequences.filter((s) => s.schema === table.schema && s.ownedBy?.table === table.name && madeInRun(s))
    units.push({
      tables: [i],
      operations: [
        ...(tables[i].action === 'recreate' ? [statement({ sql: `DROP TABLE ${qualified(tables[i].targetSchema, table.name)}` })] : []),
        ...(sequencesInUnit.get(i) ?? []).map((s) => statement(createSequence(ctx, s))),
        statement(createTable(ctx, table)),
        ...owned.map((s) => sequenceOwnedBy(ctx, s)).filter((s) => s !== undefined).map(statement),
        ...tableComments(ctx, table).map(statement),
        ...(request.copyData ? [{ kind: 'load' as const, table: i }] : []),
        ...postData(ctx, table).map(statement),
      ],
    })
  }
  for (const group of groups) {
    units.push({
      tables: group.order,
      operations: [
        ...group.deleteOrder.map((i): Operation => ({ kind: 'statement', statement: { sql: `DELETE FROM ${qualified(tables[i].targetSchema, tables[i].name)}` }, table: i })),
        ...group.order.map((i): Operation => ({ kind: 'load', table: i })),
      ],
    })
  }

  // Sequence values: the source's for those made in the run; forward only for the target's own.
  const sequenceValues: SequenceValue[] = []
  if (request.copyData) {
    for (const sequence of source.sequences) {
      const users = tables.map((_, i) => i).filter((i) => copied(i) && sourceTables[i].sequences.includes(qualifiedKey(sequence)))
      if (users.length === 0) continue
      const createdBy = [...sequencesInUnit].find(([, list]) => list.includes(sequence))?.[0]
        ?? (sequence.identity ? created.find((i) => sourceTables[i].schema === sequence.schema && sourceTables[i].name === sequence.ownedBy?.table) : undefined)
      const made = madeInRun(sequence) || createdBy !== undefined
      if (!made && !targetSequences.has(mappedKey(sequence))) continue
      sequenceValues.push({
        sequence, setval: setSequenceValue(ctx, sequence, !made), forwardOnly: !made, tables: users, ...(createdBy !== undefined && { createdBy }),
      })
    }
  }

  // ---- Permissions on the target
  const needsDdl = request.copyStructure || request.tables.some((t) => t.action === 'recreate')
  if (options.targetPermissions) {
    const missing = ['write', ...(needsDdl ? ['ddl'] : [])].filter((p) => !options.targetPermissions!.has(p))
    if (missing.length > 0) problems.push(`You need '${missing.join("' and '")}' permission on the target connection`)
  }

  return {
    tables,
    schemas: schemasToCreate,
    types: typesToCreate.map(mappedKey),
    sequences: [...sequencesToCreate.values(), ...[...sequencesInUnit.values()].flat()].map(mappedKey),
    foreignKeys,
    notCopied: source.notCopied,
    problems: [...problems, ...tables.flatMap((t) => t.problems)],
    warnings: [...warnings, ...tables.flatMap((t) => t.warnings)],
    needsDdl,
    prelude,
    units,
    foreignKeyStatements,
    sequenceValues,
  }
}
