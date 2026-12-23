// Builds the target's DDL from the source's catalog (SPEC-data-migration.md, decision 1).
// Pure: it puts together the text Postgres printed (types, defaults, expressions, checks,
// keys, indexes, quoted literals) and identifiers quoted here, and never parses or rewrites
// SQL. Names in a table's own schema came out unqualified, so each statement says which
// target schema its search_path must be set to; names in other schemas stay as they were.
import { qualifiedKey, type QualifiedName, type SequenceOptions, type SourceColumn, type SourceForeignKey, type SourceSequence, type SourceTable, type SourceType, type TypeRef } from './catalog'

export interface Statement {
  sql: string
  searchPath?: string // the target schema search_path must be set to while it runs
}

export interface DdlContext {
  schemaMap: Map<string, string> // source schema → target schema
  targetVersion: number // server_version_num
}

export const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`
export const qualified = (schema: string, name: string) => `${quoteIdent(schema)}.${quoteIdent(name)}`

export const mapSchema = (ctx: DdlContext, schema: string) => ctx.schemaMap.get(schema) ?? schema
export const targetName = (ctx: DdlContext, name: QualifiedName) => qualified(mapSchema(ctx, name.schema), name.name)

const refType = (ctx: DdlContext, ref: TypeRef) => `${targetName(ctx, ref)}${ref.array ? '[]' : ''}`
const collate = (collation: QualifiedName) =>
  ` COLLATE ${collation.schema === 'pg_catalog' ? quoteIdent(collation.name) : qualified(collation.schema, collation.name)}`
// Catalog numbers (int8 as text) go into DDL, which takes no parameters: checked to be integers.
const integer = (value: string) => BigInt(value).toString()

export function columnType(ctx: DdlContext, column: SourceColumn): string {
  return column.typeRef ? refType(ctx, column.typeRef) : column.type
}

export function createSchema(schema: string): Statement {
  return { sql: `CREATE SCHEMA ${quoteIdent(schema)}` }
}

// ---- Types

// Enums first, then domains, each after the domain it is based on.
export function orderTypes(types: SourceType[]): SourceType[] {
  const ordered: SourceType[] = types.filter((type) => type.kind === 'enum')
  const pending = types.filter((type) => type.kind === 'domain')
  const key = (name: QualifiedName) => qualifiedKey(name)
  while (pending.length > 0) {
    const index = pending.findIndex((domain) => domain.kind === 'domain'
      && !(domain.baseRef && pending.some((other) => key(other) === key(domain.baseRef!))))
    ordered.push(...pending.splice(index === -1 ? 0 : index, 1))
  }
  return ordered
}

export function createType(ctx: DdlContext, type: SourceType): Statement[] {
  const schema = mapSchema(ctx, type.schema)
  const name = qualified(schema, type.name)
  if (type.kind === 'enum') return [{ sql: `CREATE TYPE ${name} AS ENUM (${type.labels.join(', ')})` }]
  const base = type.baseRef ? refType(ctx, type.baseRef) : type.baseType
  const valid = type.checks.filter((check) => check.validated)
  const sql = `CREATE DOMAIN ${name} AS ${base}`
    + (type.collation ? collate(type.collation) : '')
    + (type.default !== undefined ? ` DEFAULT ${type.default}` : '')
    + (type.notNull ? ' NOT NULL' : '')
    + valid.map((check) => ` CONSTRAINT ${quoteIdent(check.name)} ${check.definition}`).join('')
  return [
    { sql, searchPath: schema },
    // pg_get_constraintdef says NOT VALID itself
    ...type.checks.filter((check) => !check.validated)
      .map((check) => ({ sql: `ALTER DOMAIN ${name} ADD CONSTRAINT ${quoteIdent(check.name)} ${check.definition}`, searchPath: schema })),
  ]
}

// ---- Sequences

const sequenceOptions = (options: SequenceOptions) =>
  `INCREMENT BY ${integer(options.increment)} MINVALUE ${integer(options.min)} MAXVALUE ${integer(options.max)}`
  + ` START WITH ${integer(options.start)} CACHE ${integer(options.cache)}${options.cycle ? ' CYCLE' : ' NO CYCLE'}`

// Not for an identity's sequence, which CREATE TABLE makes.
export function createSequence(ctx: DdlContext, sequence: SourceSequence): Statement {
  const unlogged = sequence.unlogged && ctx.targetVersion >= 150000 ? 'UNLOGGED ' : ''
  return { sql: `CREATE ${unlogged}SEQUENCE ${targetName(ctx, sequence)} AS ${sequence.type} ${sequenceOptions(sequence)}` }
}

export function sequenceOwnedBy(ctx: DdlContext, sequence: SourceSequence): Statement | undefined {
  if (!sequence.ownedBy || sequence.identity) return undefined
  const table = targetName(ctx, { schema: sequence.schema, name: sequence.ownedBy.table })
  return { sql: `ALTER SEQUENCE ${targetName(ctx, sequence)} OWNED BY ${table}.${quoteIdent(sequence.ownedBy.column)}` }
}

// The source's value. Forward only (a sequence the target already had): only when it is ahead
// of the target's next value, in the sequence's direction.
export function setSequenceValue(ctx: DdlContext, sequence: SourceSequence, forwardOnly: boolean): { sql: string; params: string[] } {
  const name = targetName(ctx, sequence)
  const params = [name, integer(sequence.lastValue), String(sequence.isCalled)]
  // Parameters go as text: postgres.js would send a string for a boolean parameter as false.
  const setval = 'SELECT setval($1::text::regclass, $2::text::bigint, $3::text::boolean)'
  if (!forwardOnly) return { sql: setval, params }
  return {
    sql: `${setval} FROM ${name} s, pg_catalog.pg_sequence q
      WHERE q.seqrelid = $1::text::regclass AND sign(q.seqincrement) * (($2::text::numeric + CASE WHEN $3::text::boolean THEN q.seqincrement ELSE 0 END)
        - (s.last_value + CASE WHEN s.is_called THEN q.seqincrement ELSE 0 END)) > 0`,
    params,
  }
}

// ---- Tables

// Postgres names a NOT NULL constraint <table>_<column>_not_null (18+), shortened past 63 bytes.
function defaultNotNullName(table: string, column: string): string | undefined {
  const name = `${table}_${column}_not_null`
  return Buffer.byteLength(name) <= 63 ? name : undefined
}

function columnDefinition(ctx: DdlContext, table: SourceTable, column: SourceColumn): string {
  let sql = `${quoteIdent(column.name)} ${columnType(ctx, column)}`
  if (column.collation) sql += collate(column.collation)
  if (column.identity) {
    const sequence = column.identitySequence
    const options = sequence
      ? ` (SEQUENCE NAME ${qualified(mapSchema(ctx, table.schema), sequence.name)} ${sequenceOptions(sequence)})`
      : ''
    sql += ` GENERATED ${column.identity === 'a' ? 'ALWAYS' : 'BY DEFAULT'} AS IDENTITY${options}`
  } else if (column.generated) {
    sql += ` GENERATED ALWAYS AS (${column.generation}) ${column.generated === 'v' ? 'VIRTUAL' : 'STORED'}`
  } else if (column.default !== undefined) {
    sql += ` DEFAULT ${column.default}`
  }
  // A NOT VALID NOT NULL (18+) is added after the data, as NOT VALID checks are.
  if (column.notNull && column.notNullValidated) {
    const named = ctx.targetVersion >= 180000 && column.notNullName !== undefined
      && column.notNullName !== defaultNotNullName(table.name, column.name)
    sql += named ? ` CONSTRAINT ${quoteIdent(column.notNullName!)} NOT NULL` : ' NOT NULL'
  }
  return sql
}

export function createTable(ctx: DdlContext, table: SourceTable): Statement {
  const schema = mapSchema(ctx, table.schema)
  const elements = [
    ...table.columns.map((column) => columnDefinition(ctx, table, column)),
    ...table.checks.filter((check) => check.validated).map((check) => `CONSTRAINT ${quoteIdent(check.name)} ${check.definition}`),
  ]
  return {
    sql: `CREATE ${table.unlogged ? 'UNLOGGED ' : ''}TABLE ${qualified(schema, table.name)} (\n  ${elements.join(',\n  ')}\n)`,
    searchPath: schema,
  }
}

export function tableComments(ctx: DdlContext, table: SourceTable): Statement[] {
  const name = targetName(ctx, table)
  return [
    ...(table.comment !== undefined ? [{ sql: `COMMENT ON TABLE ${name} IS ${table.comment}` }] : []),
    ...table.columns.filter((column) => column.comment !== undefined)
      .map((column) => ({ sql: `COMMENT ON COLUMN ${name}.${quoteIdent(column.name)} IS ${column.comment}` })),
  ]
}

// After the data, as pg_dump orders a restore: keys and exclusion constraints, NOT VALID
// checks and NOT NULLs, then the other indexes.
export function postData(ctx: DdlContext, table: SourceTable): Statement[] {
  const schema = mapSchema(ctx, table.schema)
  const alter = `ALTER TABLE ONLY ${qualified(schema, table.name)} ADD CONSTRAINT`
  return [
    ...table.keys.map((key) => ({ sql: `${alter} ${quoteIdent(key.name)} ${key.definition}`, searchPath: schema })),
    ...table.checks.filter((check) => !check.validated)
      .map((check) => ({ sql: `${alter} ${quoteIdent(check.name)} ${check.definition}`, searchPath: schema })),
    ...(ctx.targetVersion >= 180000 ? table.columns.filter((column) => column.notNull && !column.notNullValidated) : [])
      .map((column) => ({ sql: `${alter} ${quoteIdent(column.notNullName!)} NOT NULL ${quoteIdent(column.name)} NOT VALID`, searchPath: schema })),
    ...table.indexes.map((index) => ({ sql: index.definition, searchPath: schema })),
  ]
}

const ACTIONS: Record<string, string> = { r: 'RESTRICT', c: 'CASCADE', n: 'SET NULL', d: 'SET DEFAULT' }
const columnList = (columns: string[]) => columns.map(quoteIdent).join(', ')

// Built from pg_constraint's fields, so the referenced table can be mapped.
export function foreignKey(ctx: DdlContext, table: SourceTable, fk: SourceForeignKey): Statement {
  let sql = `ALTER TABLE ONLY ${targetName(ctx, table)} ADD CONSTRAINT ${quoteIdent(fk.name)}`
    + ` FOREIGN KEY (${columnList(fk.columns)}) REFERENCES ${targetName(ctx, { schema: fk.refSchema, name: fk.refTable })} (${columnList(fk.refColumns)})`
  if (fk.match === 'f') sql += ' MATCH FULL'
  if (fk.match === 'p') sql += ' MATCH PARTIAL'
  if (ACTIONS[fk.onUpdate]) sql += ` ON UPDATE ${ACTIONS[fk.onUpdate]}`
  if (ACTIONS[fk.onDelete]) sql += ` ON DELETE ${ACTIONS[fk.onDelete]}${fk.deleteSetColumns.length > 0 ? ` (${columnList(fk.deleteSetColumns)})` : ''}`
  if (fk.deferrable) sql += fk.deferred ? ' DEFERRABLE INITIALLY DEFERRED' : ' DEFERRABLE'
  // 18+: a constraint that isn't enforced is never validated either
  if (!fk.enforced) sql += ' NOT ENFORCED'
  else if (!fk.validated) sql += ' NOT VALID'
  return { sql }
}
