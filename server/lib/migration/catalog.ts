// Reads what a data migration needs from both databases' catalogs (SPEC-data-migration.md),
// inside the caller's transaction. The source is read schema by schema with search_path set
// to that schema, so Postgres prints names in it unqualified (nextval('orders_id_seq'::regclass),
// ON orders USING btree) and names in other schemas qualified; the target then runs the same
// text with search_path set to the mapped schema. Comments and enum labels come quoted by
// Postgres's quote_literal, so the DDL never quotes a literal itself.
import type postgres from 'postgres'
import type { CatalogColumn } from '../import-file'

type Queryable = Pick<postgres.TransactionSql, 'unsafe'>

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`
const ids = (oids: number[]) => oids.map(String)

export interface QualifiedName {
  schema: string
  name: string
}

export const qualifiedKey = (name: QualifiedName) => `${name.schema}.${name.name}`

// ---- The tables of some schemas

export type TableKind = 'table' | 'partitioned' | 'partition' | 'inheritance' | 'foreign'

export interface MigrationTable extends QualifiedName {
  kind: TableKind
  estimatedRows: number | null // null: never analyzed
}

// From pg_class, not information_schema.tables, which reports partitions and partitioned
// tables as plain tables.
const TABLES_SQL = `
  SELECT c.oid, n.nspname AS schema, c.relname AS name, c.relkind, c.relispartition AS partition, c.relpersistence,
    c.reltuples::float8 AS reltuples, quote_literal(obj_description(c.oid, 'pg_class')) AS comment,
    EXISTS (SELECT 1 FROM pg_inherits i WHERE i.inhrelid = c.oid OR i.inhparent = c.oid) AS inherits
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace`

interface TableRow {
  oid: number
  schema: string
  name: string
  relkind: string
  partition: boolean
  relpersistence: string
  reltuples: number
  comment: string | null
  inherits: boolean
}

function tableKind(row: TableRow): TableKind {
  if (row.relkind === 'p') return 'partitioned'
  if (row.partition) return 'partition'
  if (row.relkind === 'f') return 'foreign'
  return row.inherits ? 'inheritance' : 'table'
}

export async function listMigrationTables(sql: Queryable, schemas: string[]): Promise<MigrationTable[]> {
  const rows = (await sql.unsafe(`${TABLES_SQL}
    WHERE n.nspname = ANY($1::text[]) AND c.relkind IN ('r', 'p', 'f')
    ORDER BY n.nspname, c.relname`, [schemas])) as unknown as TableRow[]
  return rows.map((row) => ({
    schema: row.schema,
    name: row.name,
    kind: tableKind(row),
    estimatedRows: row.reltuples < 0 ? null : row.reltuples,
  }))
}

// ---- The source

// A type of a copied schema, which the DDL writes under the mapped schema.
export interface TypeRef extends QualifiedName {
  array: boolean
}

export interface SequenceOptions {
  type: string
  start: string
  increment: string
  min: string
  max: string
  cache: string
  cycle: boolean
}

export interface SourceColumn {
  name: string
  type: string // format_type: qualified unless it's pg_catalog's
  typeRef?: TypeRef // set when the type, or an array's element, belongs to a copied schema
  notNull: boolean
  notNullName?: string // 18+: the NOT NULL constraint's name
  notNullValidated: boolean // 18+: false for NOT NULL … NOT VALID
  default?: string
  identity: '' | 'a' | 'd'
  identitySequence?: SequenceOptions & { name: string }
  generated: '' | 's' | 'v'
  generation?: string
  collation?: QualifiedName // when it differs from the type's
  comment?: string // quoted
}

export interface SourceCheck {
  name: string
  definition: string // pg_get_constraintdef: CHECK (…) [NOT VALID]
  validated: boolean
}

export interface SourceKey {
  name: string
  kind: 'p' | 'u' | 'x'
  definition: string
}

export interface SourceForeignKey {
  name: string
  columns: string[]
  refSchema: string
  refTable: string
  refColumns: string[]
  onUpdate: string // pg_constraint's confupdtype: a, r, c, n, d
  onDelete: string
  match: string // f FULL, s SIMPLE, p PARTIAL
  deferrable: boolean
  deferred: boolean
  validated: boolean
  deleteSetColumns: string[] // 15+: ON DELETE SET NULL (…)
  enforced: boolean // 18+
}

export interface SourceIndex {
  name: string
  definition: string // pg_get_indexdef(oid, 0, true)
}

export interface SourceTable extends QualifiedName {
  kind: TableKind
  unlogged: boolean
  comment?: string // quoted
  columns: SourceColumn[]
  checks: SourceCheck[]
  keys: SourceKey[]
  foreignKeys: SourceForeignKey[]
  indexes: SourceIndex[]
  sequences: string[] // the keys of the sequences its columns own (identity too) or name in a default
}

export interface SourceSequence extends QualifiedName, SequenceOptions {
  unlogged: boolean
  lastValue: string
  isCalled: boolean
  ownedBy?: { table: string; column: string } // a column of a table in the same schema
  identity?: true // an identity column's, which CREATE TABLE makes
}

export interface SourceEnum extends QualifiedName {
  kind: 'enum'
  labels: string[] // quoted
}

export interface SourceDomain extends QualifiedName {
  kind: 'domain'
  baseType: string
  baseRef?: TypeRef
  collation?: QualifiedName
  default?: string
  notNull: boolean
  checks: SourceCheck[]
}

export type SourceType = SourceEnum | SourceDomain

export interface ColumnName {
  schema: string
  table: string
  column: string
}

export const columnLabel = (use: ColumnName) => `${use.schema}.${use.table}.${use.column}`

// A type or sequence outside what the run creates, which must exist in the target.
export interface Requirement extends QualifiedName {
  extension?: string
  usedBy: ColumnName[]
}

export interface NotCopied {
  views: number
  materializedViews: number
  functions: number
  procedures: number
  triggers: number
  rules: number
  policies: number
  sequences: number
  types: number
  storageSettings: number // tables with storage parameters, a tablespace, column storage or statistics settings
}

export interface SourceCatalog {
  serverVersion: number
  schemas: string[] // the copied schemas
  tables: SourceTable[] // in the order asked for
  sequences: SourceSequence[] // those the tables own (identity too) or name in a default
  types: SourceType[] // enums and domains of the copied schemas that the columns use
  requiredTypes: Requirement[] // types of other schemas, other kinds, or extensions
  requiredSequences: Requirement[] // sequences of other schemas named in defaults
  notCopied: NotCopied
}

interface TypeRow {
  oid: number
  schema: string
  name: string
  kind: string // typtype
  element: number | null
  base: number
  extension: string | null
}

interface ColumnRow {
  table: number
  attnum: number
  name: string
  type_oid: number
  type: string
  not_null: boolean
  identity: '' | 'a' | 'd'
  generated: '' | 's' | 'v'
  expression: string | null
  collation: QualifiedName | null
  comment: string | null
}

interface ConstraintRow {
  table: number
  name: string
  kind: string
  validated: boolean
  definition: string
  columns: string[] | null
  ref_schema: string | null
  ref_table: string | null
  ref_columns: string[] | null
  on_update: string
  on_delete: string
  match: string
  deferrable: boolean
  deferred: boolean
  delete_set_columns: string[] | null
  enforced: boolean
}

interface SequenceRow {
  oid: number
  table: number
  attnum: number
  dependency: 'a' | 'i' | 'n' // owned (serial), identity, named in a default
  schema: string
  name: string
  type: string
  start: string
  increment: string
  min: string
  max: string
  cache: string
  cycle: boolean
  unlogged: boolean
}

const SEQUENCE_COLUMNS = `s.oid, n.nspname AS schema, s.relname AS name, format_type(q.seqtypid, NULL) AS type,
  q.seqstart::text AS start, q.seqincrement::text AS increment, q.seqmin::text AS min, q.seqmax::text AS max,
  q.seqcache::text AS cache, q.seqcycle AS cycle, s.relpersistence = 'u' AS unlogged`

export async function readSourceCatalog(tx: Queryable, request: { schemas: string[]; tables: QualifiedName[] }): Promise<SourceCatalog> {
  const copied = new Set(request.schemas)
  const [{ version }] = (await tx.unsafe("SELECT current_setting('server_version_num')::int AS version")) as unknown as { version: number }[]

  const found = (await tx.unsafe(`${TABLES_SQL}
    JOIN unnest($1::text[], $2::text[]) WITH ORDINALITY AS wanted(schema, name, position)
      ON wanted.schema = n.nspname AND wanted.name = c.relname
    WHERE c.relkind IN ('r', 'p', 'f') ORDER BY wanted.position`,
  [request.tables.map((t) => t.schema), request.tables.map((t) => t.name)])) as unknown as TableRow[]
  for (const wanted of request.tables) {
    if (!found.some((row) => row.schema === wanted.schema && row.name === wanted.name)) {
      throw new Error(`There is no table ${wanted.schema}.${wanted.name}`)
    }
  }
  const tables = new Map<number, SourceTable>()
  for (const row of found) {
    tables.set(row.oid, {
      schema: row.schema, name: row.name, kind: tableKind(row), unlogged: row.relpersistence === 'u',
      ...(row.comment !== null && { comment: row.comment }),
      columns: [], checks: [], keys: [], foreignKeys: [], indexes: [], sequences: [],
    })
  }
  // Only plain tables are read in full; the plan refuses the other kinds.
  const plain = found.filter((row) => tableKind(row) === 'table')
  const oids = plain.map((row) => row.oid)

  // The types the columns use, through arrays and domains' base types. Named with
  // search_path empty: qualified unless they are pg_catalog's.
  await tx.unsafe("SET LOCAL search_path TO ''")
  const columnTypes = (await tx.unsafe('SELECT DISTINCT atttypid AS oid FROM pg_attribute WHERE attrelid = ANY($1::text[]::oid[]) AND attnum > 0 AND NOT attisdropped', [ids(oids)])) as unknown as { oid: number }[]
  const typeRows = (await tx.unsafe(`
    WITH RECURSIVE graph(oid) AS (
      SELECT unnest($1::text[]::oid[])
      UNION
      SELECT next.oid FROM graph JOIN pg_type t ON t.oid = graph.oid
      CROSS JOIN LATERAL (
        SELECT e.oid FROM pg_type e WHERE e.typarray = t.oid
        UNION ALL SELECT t.typbasetype WHERE t.typbasetype <> 0
      ) next
    )
    SELECT t.oid, n.nspname AS schema, t.typname AS name, t.typtype AS kind,
      (SELECT e.oid FROM pg_type e WHERE e.typarray = t.oid) AS element, t.typbasetype AS base,
      (SELECT x.extname FROM pg_depend d JOIN pg_extension x ON x.oid = d.refobjid
        WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.refclassid = 'pg_extension'::regclass AND d.deptype = 'e') AS extension
    FROM graph JOIN pg_type t ON t.oid = graph.oid JOIN pg_namespace n ON n.oid = t.typnamespace`,
  [ids(columnTypes.map((row) => row.oid))])) as unknown as TypeRow[]
  const typeByOid = new Map(typeRows.map((row) => [row.oid, row]))
  const named = (oid: number) => {
    const type = typeByOid.get(oid)!
    return type.element ? { type: typeByOid.get(type.element)!, array: true } : { type, array: false }
  }
  const refOf = (oid: number): TypeRef | undefined => {
    const { type, array } = named(oid)
    return copied.has(type.schema) ? { schema: type.schema, name: type.name, array } : undefined
  }
  const createdTypes = new Set<number>() // enums and domains of copied schemas, made by the run
  const requiredTypes = new Map<string, Requirement>()
  const visit = (oid: number, usedBy: ColumnName) => {
    const { type } = named(oid)
    if (type.schema === 'pg_catalog') return
    if (copied.has(type.schema) && !type.extension && (type.kind === 'e' || type.kind === 'd')) {
      createdTypes.add(type.oid)
    } else {
      const key = qualifiedKey(type)
      const requirement = requiredTypes.get(key) ?? { schema: type.schema, name: type.name, usedBy: [], ...(type.extension && { extension: type.extension }) }
      if (!requirement.usedBy.some((use) => columnLabel(use) === columnLabel(usedBy))) requirement.usedBy.push(usedBy)
      requiredTypes.set(key, requirement)
      return
    }
    if (type.base) visit(type.base, usedBy)
  }

  // Each schema's tables and domains, read with search_path set to that schema.
  const columnAt = new Map<string, SourceColumn>() // by table oid and attnum
  const sequences = new Map<number, SourceSequence>()
  const requiredSequences = new Map<string, Requirement>()
  const types: SourceType[] = []
  const tableSchemas = [...new Set(plain.map((row) => row.schema))]
  for (const schema of tableSchemas) {
    await tx.unsafe(`SET LOCAL search_path TO ${quoteIdent(schema)}`)
    const schemaOids = ids(plain.filter((row) => row.schema === schema).map((row) => row.oid))

    const columns = (await tx.unsafe(`
      SELECT a.attrelid AS table, a.attnum, a.attname AS name, a.atttypid AS type_oid, format_type(a.atttypid, a.atttypmod) AS type,
        a.attnotnull AS not_null, a.attidentity AS identity, a.attgenerated AS generated, pg_get_expr(d.adbin, d.adrelid) AS expression,
        CASE WHEN a.attcollation <> t.typcollation THEN json_build_object('schema', cn.nspname, 'name', co.collname) END AS collation,
        quote_literal(col_description(a.attrelid, a.attnum)) AS comment
      FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      LEFT JOIN pg_collation co ON co.oid = a.attcollation LEFT JOIN pg_namespace cn ON cn.oid = co.collnamespace
      WHERE a.attrelid = ANY($1::text[]::oid[]) AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY a.attrelid, a.attnum`, [schemaOids])) as unknown as ColumnRow[]
    for (const row of columns) {
      const table = tables.get(row.table)!
      const typeRef = refOf(row.type_oid)
      const column: SourceColumn = {
        name: row.name,
        type: row.type,
        ...(typeRef && { typeRef }),
        notNull: row.not_null,
        notNullValidated: true,
        ...(row.expression !== null && !row.generated && { default: row.expression }),
        identity: row.identity,
        generated: row.generated,
        ...(row.expression !== null && row.generated && { generation: row.expression }),
        ...(row.collation && { collation: row.collation }),
        ...(row.comment !== null && { comment: row.comment }),
      }
      table.columns.push(column)
      columnAt.set(`${row.table}:${row.attnum}`, column)
      visit(row.type_oid, { schema: table.schema, table: table.name, column: row.name })
    }

    const constraints = (await tx.unsafe(`
      SELECT c.conrelid AS table, c.conname AS name, c.contype AS kind, c.convalidated AS validated,
        pg_get_constraintdef(c.oid, true) AS definition,
        (SELECT json_agg(a.attname ORDER BY k.i) FROM unnest(c.conkey) WITH ORDINALITY k(n, i)
          JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n) AS columns,
        rn.nspname AS ref_schema, r.relname AS ref_table,
        (SELECT json_agg(a.attname ORDER BY k.i) FROM unnest(c.confkey) WITH ORDINALITY k(n, i)
          JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.n) AS ref_columns,
        c.confupdtype AS on_update, c.confdeltype AS on_delete, c.confmatchtype AS match,
        c.condeferrable AS deferrable, c.condeferred AS deferred,
        ${version >= 150000 ? `(SELECT json_agg(a.attname ORDER BY k.i) FROM unnest(c.confdelsetcols) WITH ORDINALITY k(n, i)
          JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n)` : 'NULL::json'} AS delete_set_columns,
        ${version >= 180000 ? 'c.conenforced' : 'true'} AS enforced
      FROM pg_constraint c LEFT JOIN pg_class r ON r.oid = c.confrelid LEFT JOIN pg_namespace rn ON rn.oid = r.relnamespace
      WHERE c.conrelid = ANY($1::text[]::oid[]) AND c.contype IN ('c', 'p', 'u', 'x', 'f', 'n')
      ORDER BY c.conrelid, c.conname`, [schemaOids])) as unknown as ConstraintRow[]
    for (const row of constraints) {
      const table = tables.get(row.table)!
      if (row.kind === 'n') {
        // 18+: NOT NULL constraints have names, and may be NOT VALID.
        const column = table.columns.find((c) => c.name === row.columns![0])!
        column.notNullName = row.name
        column.notNullValidated = row.validated
      } else if (row.kind === 'c') {
        table.checks.push({ name: row.name, definition: row.definition, validated: row.validated })
      } else if (row.kind === 'f') {
        table.foreignKeys.push({
          name: row.name, columns: row.columns!, refSchema: row.ref_schema!, refTable: row.ref_table!, refColumns: row.ref_columns!,
          onUpdate: row.on_update, onDelete: row.on_delete, match: row.match, deferrable: row.deferrable, deferred: row.deferred,
          validated: row.validated, deleteSetColumns: row.delete_set_columns ?? [], enforced: row.enforced,
        })
      } else {
        table.keys.push({ name: row.name, kind: row.kind as SourceKey['kind'], definition: row.definition })
      }
    }

    const indexes = (await tx.unsafe(`
      SELECT i.indrelid AS table, ic.relname AS name, pg_get_indexdef(i.indexrelid, 0, true) AS definition
      FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
      WHERE i.indrelid = ANY($1::text[]::oid[]) AND NOT EXISTS (
        SELECT 1 FROM pg_constraint c WHERE c.conrelid = i.indrelid AND c.conindid = i.indexrelid AND c.contype IN ('p', 'u', 'x'))
      ORDER BY i.indrelid, ic.relname`, [schemaOids])) as unknown as { table: number; name: string; definition: string }[]
    for (const row of indexes) tables.get(row.table)!.indexes.push({ name: row.name, definition: row.definition })

    // Sequences: owned by a column (serial), an identity's, or named in a default.
    const sequenceRows = (await tx.unsafe(`
      SELECT ${SEQUENCE_COLUMNS}, d.refobjid AS table, d.refobjsubid AS attnum, d.deptype AS dependency
      FROM pg_depend d JOIN pg_class s ON s.oid = d.objid AND s.relkind = 'S'
      JOIN pg_namespace n ON n.oid = s.relnamespace JOIN pg_sequence q ON q.seqrelid = s.oid
      WHERE d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')
        AND d.refobjid = ANY($1::text[]::oid[])
      UNION ALL
      SELECT ${SEQUENCE_COLUMNS}, ad.adrelid AS table, ad.adnum AS attnum, 'n' AS dependency
      FROM pg_attrdef ad JOIN pg_depend d ON d.classid = 'pg_attrdef'::regclass AND d.objid = ad.oid AND d.refclassid = 'pg_class'::regclass
      JOIN pg_class s ON s.oid = d.refobjid AND s.relkind = 'S'
      JOIN pg_namespace n ON n.oid = s.relnamespace JOIN pg_sequence q ON q.seqrelid = s.oid
      WHERE ad.adrelid = ANY($1::text[]::oid[])
      ORDER BY schema, name`, [schemaOids])) as unknown as SequenceRow[]
    for (const row of sequenceRows) {
      const table = tables.get(row.table)!
      const column = columnAt.get(`${row.table}:${row.attnum}`)!
      const options: SequenceOptions = { type: row.type, start: row.start, increment: row.increment, min: row.min, max: row.max, cache: row.cache, cycle: row.cycle }
      if (row.dependency === 'i') column.identitySequence = { name: row.name, ...options }
      if (!copied.has(row.schema)) {
        const key = qualifiedKey(row)
        const requirement = requiredSequences.get(key) ?? { schema: row.schema, name: row.name, usedBy: [] }
        requirement.usedBy.push({ schema: table.schema, table: table.name, column: column.name })
        requiredSequences.set(key, requirement)
        continue
      }
      const sequence = sequences.get(row.oid) ?? { schema: row.schema, name: row.name, ...options, unlogged: row.unlogged, lastValue: row.start, isCalled: false }
      if (row.dependency !== 'n') sequence.ownedBy = { table: table.name, column: column.name }
      if (row.dependency === 'i') sequence.identity = true
      sequences.set(row.oid, sequence)
      const key = qualifiedKey(sequence)
      if (!table.sequences.includes(key)) table.sequences.push(key)
    }
  }

  // Enums and domains of the copied schemas, in their own schema's search_path.
  const created = typeRows.filter((row) => createdTypes.has(row.oid))
  for (const schema of [...new Set(created.map((row) => row.schema))].sort()) {
    await tx.unsafe(`SET LOCAL search_path TO ${quoteIdent(schema)}`)
    const enums = (await tx.unsafe(`
      SELECT t.oid, coalesce(json_agg(quote_literal(e.enumlabel) ORDER BY e.enumsortorder) FILTER (WHERE e.oid IS NOT NULL), '[]') AS labels
      FROM pg_type t LEFT JOIN pg_enum e ON e.enumtypid = t.oid
      WHERE t.oid = ANY($1::text[]::oid[]) AND t.typtype = 'e' GROUP BY t.oid`,
    [ids(created.filter((row) => row.schema === schema).map((row) => row.oid))])) as unknown as { oid: number; labels: string[] }[]
    const domains = (await tx.unsafe(`
      SELECT t.oid, t.typbasetype AS base, format_type(t.typbasetype, t.typtypmod) AS base_type, t.typnotnull AS not_null,
        pg_get_expr(t.typdefaultbin, 0) AS default,
        CASE WHEN t.typcollation <> b.typcollation THEN json_build_object('schema', cn.nspname, 'name', co.collname) END AS collation,
        coalesce((SELECT json_agg(json_build_object('name', c.conname, 'definition', pg_get_constraintdef(c.oid, true), 'validated', c.convalidated) ORDER BY c.conname)
          FROM pg_constraint c WHERE c.contypid = t.oid AND c.contype = 'c'), '[]') AS checks
      FROM pg_type t JOIN pg_type b ON b.oid = t.typbasetype
      LEFT JOIN pg_collation co ON co.oid = t.typcollation LEFT JOIN pg_namespace cn ON cn.oid = co.collnamespace
      WHERE t.oid = ANY($1::text[]::oid[]) AND t.typtype = 'd'`,
    [ids(created.filter((row) => row.schema === schema).map((row) => row.oid))])) as unknown as {
      oid: number; base: number; base_type: string; not_null: boolean; default: string | null; collation: QualifiedName | null; checks: SourceCheck[]
    }[]
    for (const row of created.filter((r) => r.schema === schema).sort((a, b) => a.name.localeCompare(b.name))) {
      const labels = enums.find((e) => e.oid === row.oid)
      if (labels) {
        types.push({ kind: 'enum', schema, name: row.name, labels: labels.labels })
        continue
      }
      const domain = domains.find((d) => d.oid === row.oid)!
      const baseRef = refOf(domain.base)
      types.push({
        kind: 'domain', schema, name: row.name, baseType: domain.base_type, ...(baseRef && { baseRef }),
        ...(domain.collation && { collation: domain.collation }),
        ...(domain.default !== null && { default: domain.default }),
        notNull: domain.not_null, checks: domain.checks,
      })
    }
  }

  // Sequence values, as pg_dump reads them.
  const sequenceList = [...sequences.values()]
  if (sequenceList.length > 0) {
    const values = (await tx.unsafe(sequenceList.map((s, i) =>
      `SELECT ${i} AS i, last_value::text AS last_value, is_called FROM ${quoteIdent(s.schema)}.${quoteIdent(s.name)}`).join(' UNION ALL '))) as unknown as { i: number; last_value: string; is_called: boolean }[]
    for (const row of values) Object.assign(sequenceList[row.i], { lastValue: row.last_value, isCalled: row.is_called })
  }

  return {
    serverVersion: version,
    schemas: request.schemas,
    tables: [...tables.values()],
    sequences: sequenceList.sort((a, b) => qualifiedKey(a).localeCompare(qualifiedKey(b))),
    types,
    requiredTypes: [...requiredTypes.values()],
    requiredSequences: [...requiredSequences.values()],
    notCopied: await readNotCopied(tx, version, request.schemas, oids, [...sequences.keys()], [...createdTypes]),
  }
}

const NOT_EXTENSION = (catalog: string, oid: string) =>
  `NOT EXISTS (SELECT 1 FROM pg_depend x WHERE x.classid = '${catalog}'::regclass AND x.objid = ${oid} AND x.deptype = 'e')`

async function readNotCopied(tx: Queryable, version: number, schemas: string[], tables: number[], sequences: number[], types: number[]): Promise<NotCopied> {
  const [row] = (await tx.unsafe(`
    WITH ns AS (SELECT oid FROM pg_namespace WHERE nspname = ANY($1::text[])),
    tables AS (SELECT unnest($2::text[]::oid[]) AS oid)
    SELECT
      (SELECT count(*) FROM pg_class c WHERE c.relnamespace IN (SELECT oid FROM ns) AND c.relkind = 'v' AND ${NOT_EXTENSION('pg_class', 'c.oid')})::int AS views,
      (SELECT count(*) FROM pg_class c WHERE c.relnamespace IN (SELECT oid FROM ns) AND c.relkind = 'm' AND ${NOT_EXTENSION('pg_class', 'c.oid')})::int AS materialized_views,
      (SELECT count(*) FROM pg_proc p WHERE p.pronamespace IN (SELECT oid FROM ns) AND p.prokind IN ('f', 'w', 'a') AND ${NOT_EXTENSION('pg_proc', 'p.oid')})::int AS functions,
      (SELECT count(*) FROM pg_proc p WHERE p.pronamespace IN (SELECT oid FROM ns) AND p.prokind = 'p' AND ${NOT_EXTENSION('pg_proc', 'p.oid')})::int AS procedures,
      (SELECT count(*) FROM pg_trigger t WHERE t.tgrelid IN (SELECT oid FROM tables) AND NOT t.tgisinternal)::int AS triggers,
      (SELECT count(*) FROM pg_rewrite r WHERE r.ev_class IN (SELECT oid FROM tables) AND r.rulename <> '_RETURN')::int AS rules,
      (SELECT count(*) FROM pg_policy p WHERE p.polrelid IN (SELECT oid FROM tables))::int AS policies,
      -- Sequences of their own: not those that belong to a table's column, nor those the run copies
      (SELECT count(*) FROM pg_class s WHERE s.relnamespace IN (SELECT oid FROM ns) AND s.relkind = 'S' AND s.oid <> ALL ($3::text[]::oid[])
        AND ${NOT_EXTENSION('pg_class', 's.oid')}
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = s.oid AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')))::int AS sequences,
      -- Types of their own: not arrays, tables' row types or multiranges, nor those the run copies
      (SELECT count(*) FROM pg_type t WHERE t.typnamespace IN (SELECT oid FROM ns) AND t.oid <> ALL ($4::text[]::oid[])
        AND t.typtype IN ('b', 'c', 'd', 'e', 'r') AND NOT EXISTS (SELECT 1 FROM pg_type e WHERE e.typarray = t.oid)
        AND (t.typrelid = 0 OR (SELECT relkind FROM pg_class WHERE oid = t.typrelid) = 'c')
        AND ${NOT_EXTENSION('pg_type', 't.oid')})::int AS types,
      (SELECT count(*) FROM pg_class c WHERE c.oid IN (SELECT oid FROM tables) AND (c.reloptions IS NOT NULL OR c.reltablespace <> 0
        OR c.relreplident <> 'd' OR EXISTS (SELECT 1 FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
          WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND (EXISTS (SELECT 1 FROM pg_options_to_table(a.attoptions) o
              WHERE o.option_name IN ('n_distinct', 'n_distinct_inherited'))
            OR coalesce(a.attstattarget, -1) >= 0 OR a.attstorage <> t.typstorage${version >= 140000 ? " OR a.attcompression <> ''" : ''}))))::int AS storage_settings`,
  [schemas, ids(tables), ids(sequences), ids(types)])) as unknown as Record<string, number>[]
  return {
    views: row.views, materializedViews: row.materialized_views, functions: row.functions, procedures: row.procedures,
    triggers: row.triggers, rules: row.rules, policies: row.policies, sequences: row.sequences, types: row.types,
    storageSettings: row.storage_settings,
  }
}

// ---- The target

export interface TargetTable extends QualifiedName {
  kind: string // pg_class.relkind
  columns: CatalogColumn[] // for tables ('r', 'p')
  ownedSequences: string[] // keys of the sequences that a DROP TABLE drops with it
}

export interface TargetForeignKey {
  name: string
  schema: string
  table: string
  refSchema: string
  refTable: string
  onDelete: string
}

export interface TargetCatalog {
  serverVersion: number
  schemas: string[] // those asked for that exist
  tables: TargetTable[] // every relation of the schemas asked for that a table's name can clash with, and the tables asked for by name
  types: QualifiedName[] // of those asked for, the ones that exist
  sequences: QualifiedName[] // the same
  foreignKeys: TargetForeignKey[] // from or into a table of the schemas asked for
}

export interface TargetLookups {
  schemas: string[]
  tables: QualifiedName[]
  types: QualifiedName[]
  sequences: QualifiedName[]
}

export async function readTargetCatalog(tx: postgres.TransactionSql, lookups: TargetLookups): Promise<TargetCatalog> {
  const [{ version }] = (await tx.unsafe("SELECT current_setting('server_version_num')::int AS version")) as unknown as { version: number }[]
  const schemas = (await tx.unsafe('SELECT nspname AS name FROM pg_namespace WHERE nspname = ANY($1::text[]) ORDER BY nspname', [lookups.schemas])) as unknown as { name: string }[]
  const pairs = (names: QualifiedName[]) => [names.map((n) => n.schema), names.map((n) => n.name)]
  const relations = (await tx.unsafe(`
    SELECT c.oid, n.nspname AS schema, c.relname AS name, c.relkind AS kind,
      coalesce((SELECT json_agg(sn.nspname || '.' || s.relname ORDER BY s.relname) FROM pg_depend d
        JOIN pg_class s ON s.oid = d.objid AND s.relkind = 'S' JOIN pg_namespace sn ON sn.oid = s.relnamespace
        WHERE d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass AND d.refobjid = c.oid AND d.deptype IN ('a', 'i')), '[]') AS owned
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p', 'f', 'v', 'm') AND (n.nspname = ANY($1::text[])
      OR (n.nspname, c.relname) IN (SELECT * FROM unnest($2::text[], $3::text[])))
    ORDER BY n.nspname, c.relname`, [lookups.schemas, ...pairs(lookups.tables)])) as unknown as { oid: number; schema: string; name: string; kind: string; owned: string[] }[]
  // The columns as the import's tableColumns gives them, for every table in one query.
  const columns = (await tx.unsafe(`
    SELECT a.attrelid AS table, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attidentity AS identity,
      a.attgenerated AS generated, coalesce(a.attnum = ANY (i.indkey::int2[]), false) AS key
    FROM pg_attribute a LEFT JOIN pg_index i ON i.indrelid = a.attrelid AND i.indisprimary
    WHERE a.attrelid = ANY($1::text[]::oid[]) AND a.attnum > 0 AND NOT a.attisdropped
    ORDER BY a.attrelid, a.attnum`, [ids(relations.filter((row) => ['r', 'p'].includes(row.kind)).map((row) => row.oid))])) as unknown as (CatalogColumn & { table: number })[]
  const tables: TargetTable[] = relations.map((row) => ({
    schema: row.schema, name: row.name, kind: row.kind, ownedSequences: row.owned,
    columns: columns.filter((column) => column.table === row.oid)
      .map((column) => ({ name: column.name, type: column.type, identity: column.identity, generated: column.generated, key: column.key })),
  }))
  const existing = async (catalog: 'pg_type' | 'pg_class', names: QualifiedName[]) => (await tx.unsafe(`
    SELECT n.nspname AS schema, o.${catalog === 'pg_type' ? 'typname' : 'relname'} AS name
    FROM ${catalog} o JOIN pg_namespace n ON n.oid = o.${catalog === 'pg_type' ? 'typnamespace' : 'relnamespace'}
    JOIN unnest($1::text[], $2::text[]) AS wanted(schema, name) ON wanted.schema = n.nspname AND wanted.name = o.${catalog === 'pg_type' ? 'typname' : 'relname'}
    ${catalog === 'pg_class' ? "WHERE o.relkind = 'S'" : ''}`, pairs(names))) as unknown as QualifiedName[]
  const foreignKeys = (await tx.unsafe(`
    SELECT c.conname AS name, n.nspname AS schema, t.relname AS table, rn.nspname AS "refSchema", r.relname AS "refTable", c.confdeltype AS "onDelete"
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_class r ON r.oid = c.confrelid JOIN pg_namespace rn ON rn.oid = r.relnamespace
    WHERE c.contype = 'f' AND (n.nspname = ANY($1::text[]) OR rn.nspname = ANY($1::text[]))
    ORDER BY n.nspname, t.relname, c.conname`, [lookups.schemas])) as unknown as TargetForeignKey[]
  return {
    serverVersion: version,
    schemas: schemas.map((row) => row.name),
    tables,
    types: await existing('pg_type', lookups.types),
    sequences: await existing('pg_class', lookups.sequences),
    foreignKeys,
  }
}
