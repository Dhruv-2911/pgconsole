// Data migration (SPEC-data-migration.md): the dialog's selection and schema mapping, the
// actions each mode offers, and the texts of its notices. The server's plan uses the actions
// and the reasons too.

export type ExistingAction = 'skip' | 'append' | 'replace' | 'recreate'

export const ACTION_LABELS: Record<ExistingAction, string> = {
  skip: 'Skip',
  append: 'Append',
  replace: 'Replace rows',
  recreate: 'Drop and recreate',
}

// What can be done to a table that exists in the target, with Structure and Data on or off
export function existingActions(copyStructure: boolean, copyData: boolean): ExistingAction[] {
  if (copyStructure && copyData) return ['skip', 'append', 'replace', 'recreate']
  if (copyStructure) return ['skip', 'recreate']
  return copyData ? ['skip', 'append', 'replace'] : ['skip']
}

// A table's own action while the mode offers it, else the default for existing tables (or Skip)
export function effectiveAction(own: ExistingAction | undefined, fallback: ExistingAction, copyStructure: boolean, copyData: boolean): ExistingAction {
  const offered = existingActions(copyStructure, copyData)
  if (own && offered.includes(own)) return own
  return offered.includes(fallback) ? fallback : 'skip'
}

// Why a kind of table isn't copied; plain tables are
const UNSUPPORTED_KINDS: Record<string, string> = {
  partitioned: "is partitioned; partitioned tables aren't copied",
  partition: "is a partition; partitions aren't copied",
  inheritance: "is in an inheritance tree; such tables aren't copied",
  foreign: "is a foreign table; foreign tables aren't copied",
}

export const unsupportedReason = (kind: string): string | undefined => UNSUPPORTED_KINDS[kind]

// ---- The table selection

export interface MigrationTableEntry {
  schema: string
  name: string
  kind: string
  estimatedRows?: number
}

export const tableKey = (schema: string, name: string) => JSON.stringify([schema, name])

export function filterTables<T extends MigrationTableEntry>(tables: T[], filter: string): T[] {
  const wanted = filter.trim().toLowerCase()
  if (!wanted) return tables
  return tables.filter((t) => t.name.toLowerCase().includes(wanted) || `${t.schema}.${t.name}`.toLowerCase().includes(wanted))
}

// The given tables' keys added or removed; unsupported tables are never added
export function setSelected(selected: ReadonlySet<string>, tables: MigrationTableEntry[], on: boolean): Set<string> {
  const next = new Set(selected)
  for (const t of tables) {
    if (on && !unsupportedReason(t.kind)) next.add(tableKey(t.schema, t.name))
    if (!on) next.delete(tableKey(t.schema, t.name))
  }
  return next
}

export type CheckState = 'checked' | 'mixed' | 'unchecked'

// A schema's checkbox, from the selectable tables it shows
export function schemaCheckState(tables: MigrationTableEntry[], selected: ReadonlySet<string>, schema: string): CheckState {
  const keys = tables.filter((t) => t.schema === schema && !unsupportedReason(t.kind)).map((t) => tableKey(t.schema, t.name))
  const chosen = keys.filter((key) => selected.has(key)).length
  if (chosen === 0) return 'unchecked'
  return chosen === keys.length ? 'checked' : 'mixed'
}

// ---- Source and target

// A chosen source schema; target is set once it is edited (or swapped)
export interface SchemaChoice {
  source: string
  target?: string
}

interface DatabaseLike {
  id: string
  host: string
  port: number
  database: string
}

// The server checks it again, by the database's identity; this decides only the suggestion
export function isSameDatabase(a: DatabaseLike | undefined, b: DatabaseLike | undefined): boolean {
  if (!a || !b) return false
  return a.id === b.id || (a.host === b.host && a.port === b.port && a.database === b.database)
}

export const defaultTargetSchema = (source: string, sameDatabase: boolean) => (sameDatabase ? `${source}_copy` : source)

export const targetSchemaOf = (choice: SchemaChoice, sameDatabase: boolean) => choice.target ?? defaultTargetSchema(choice.source, sameDatabase)

export function targetSchemaProblem(source: string, target: string, sameDatabase: boolean): string {
  if (!target.trim()) return 'Choose a target schema'
  if (sameDatabase && target === source) return `Choose another target schema, such as ${source}_copy`
  return ''
}

export interface Sides {
  sourceId: string
  targetId: string
  schemas: SchemaChoice[]
}

export function swapSides(sides: Sides, sameDatabase: boolean): Sides {
  return {
    sourceId: sides.targetId,
    targetId: sides.sourceId,
    schemas: sides.schemas.map((choice) => ({ source: targetSchemaOf(choice, sameDatabase), target: choice.source })),
  }
}

// ---- The notices

export const connectionLabel = (c: { name: string; serverId: string; serverName: string; database: string }) =>
  c.serverId ? `${c.serverName} / ${c.database}` : c.name

const count = (n: number, noun: string) => `${n.toLocaleString('en-US')} ${noun}${n === 1 ? '' : 's'}`

export function progressText(target: string, p: { table: number; tables: number; current: string; totalRows: number }): string {
  return `Migrating to ${target}: table ${p.table} of ${p.tables} (${p.current}), ${count(p.totalRows, 'row')}`
}

export function completionText(target: string, results: { action: string; error: string; skipReason: string }[], rows: number, failed: number): string {
  const copied = results.filter((r) => r.action !== 'skip' && !r.skipReason).length
  if (failed > 0) return `Migrated ${copied - failed} of ${count(copied, 'table')}; ${failed} failed`
  return `Migrated ${count(copied, 'table')}, ${count(rows, 'row')} to ${target}`
}

export const cancelledText = (target: string) => ({ title: `Migration to ${target} cancelled`, description: 'Nothing was changed' })

export const failureTitle = (target: string) => `Couldn't migrate to ${target}`

// ---- Review and Details

export interface NotCopiedCounts {
  views: number
  materializedViews: number
  functions: number
  procedures: number
  triggers: number
  rules: number
  policies: number
  sequences: number
  types: number
  storageSettings: number // tables with storage parameters, a tablespace or column storage settings
}

const NOT_COPIED: [key: keyof NotCopiedCounts, one: string, many: string][] = [
  ['views', 'view', 'views'],
  ['materializedViews', 'materialized view', 'materialized views'],
  ['functions', 'function', 'functions'],
  ['procedures', 'procedure', 'procedures'],
  ['triggers', 'trigger', 'triggers'],
  ['rules', 'rule', 'rules'],
  ['policies', 'policy', 'policies'],
  ['sequences', 'sequence', 'sequences'],
  ['types', 'type', 'types'],
]

// The objects of the chosen schemas that aren't copied, counted; '' when there are none
export function notCopiedText(counts: NotCopiedCounts): string {
  const parts = NOT_COPIED.filter(([key]) => counts[key] > 0).map(([key, one, many]) => `${counts[key].toLocaleString('en-US')} ${counts[key] === 1 ? one : many}`)
  if (counts.storageSettings > 0) parts.push(`the storage settings of ${count(counts.storageSettings, 'table')}`)
  return parts.join(', ')
}

export function durationText(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`
  return `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`
}
