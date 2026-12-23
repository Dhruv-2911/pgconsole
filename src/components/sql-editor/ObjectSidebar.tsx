import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { RefreshCw, ScrollText } from 'lucide-react'
import { useQueryClient } from '@tanstack/react-query'
import { SearchInput } from '../ui/search-input'
import { SchemaSelector } from './SchemaSelector'
import { ObjectTree, type ObjectType } from './ObjectTree'
import { Button } from '../ui/button'
import { Tooltip, TooltipTrigger, TooltipContent } from '../ui/tooltip'
import { useMaterializedViews, useFunctions, useProcedures, useRefreshSchemaCache, invalidateSchemaQueries, connectionKeys } from '../../hooks/useQuery'
import { useConnectionPermissions } from '../../hooks/usePermissions'
import { ExportFileDialog } from './ExportFileDialog'
import { ImportFileDialog, type ImportTarget } from './ImportFileDialog'
import { DumpSqlFileDialog } from './DumpSqlFileDialog'
import { DataMigrationDialog, type DataMigrationSource } from './DataMigrationDialog'
import { useSetting } from '../../hooks/useSetting'
import type { SelectedObject } from './SQLEditorLayout'

interface ObjectSidebarProps {
  connectionId: string
  selectedObject: SelectedObject | null
  onObjectSelect: (obj: SelectedObject | null) => void
  onObjectDoubleClick: (schema: string, objectName: string, objectType: ObjectType) => void
  onViewSchema: (schema: string, objectName: string, objectType: ObjectType) => void
  onGenerateSQL?: (schema: string, objectName: string, objectType: ObjectType, sqlType: 'select' | 'insert' | 'update' | 'delete' | 'create_table' | 'alter_add_column') => void
  selectedSchema: string | null
  onSchemaChange: (schema: string | null) => void
  onNewQuery?: (content?: string) => string
  // Data passed from parent (fetched in useEditorNavigation)
  schemas: string[]
  tables: Array<{ name: string; type: string }>
  isSchemasLoading: boolean
  isTablesLoading: boolean
  isSchemasRefetching: boolean
  isTablesRefetching: boolean
  schemasError: Error | null
  tablesError: Error | null
}

export function ObjectSidebar({
  connectionId,
  selectedObject,
  onObjectSelect,
  onObjectDoubleClick,
  onViewSchema,
  onGenerateSQL,
  selectedSchema,
  onSchemaChange,
  onNewQuery,
  schemas,
  tables,
  isSchemasLoading,
  isTablesLoading,
  isSchemasRefetching,
  isTablesRefetching,
  schemasError,
  tablesError,
}: ObjectSidebarProps) {
  const [searchQuery, setSearchQuery] = useState('')
  // Exporting a table to a file: the desktop app only, with the export permission
  const [exportTable, setExportTable] = useState<{ schema: string; table: string } | null>(null)
  // Importing a file: the desktop app only, with the write permission (and ddl for a new table)
  const [importTarget, setImportTarget] = useState<ImportTarget | null>(null)
  const { hasRead, hasExport, hasWrite, hasDdl } = useConnectionPermissions(connectionId)
  const canExportToFile = !!window.pgconsoleDesktop && hasExport
  const canImportFromFile = !!window.pgconsoleDesktop && hasWrite
  const canImportNewTable = canImportFromFile && hasDdl && !!selectedSchema
  // Dumping a table to a SQL file: the desktop app only, with the read and export permissions
  const [dumpTable, setDumpTable] = useState<{ schema: string; table: string } | null>(null)
  const canDumpToFile = !!window.pgconsoleDesktop && hasRead && hasExport
  // Data migration from this database: the browser version and the desktop app, with read and
  // export; not in the demo, whose one database can't serve both sides
  const [migrateFrom, setMigrateFrom] = useState<DataMigrationSource | null>(null)
  const { demo } = useSetting()
  const canMigrate = hasRead && hasExport && !demo
  const queryClient = useQueryClient()
  const navigate = useNavigate()

  // AI schema cache refresh
  const { mutate: refreshSchemaCache } = useRefreshSchemaCache()

  // Fetch materialized views, functions, and procedures
  const { data: materializedViewsData = [], isLoading: mvLoading, error: mvError, isFetching: mvFetching } = useMaterializedViews(connectionId, selectedSchema || '')
  const { data: functionsData = [], isLoading: functionsLoading, error: functionsError, isFetching: fnFetching } = useFunctions(connectionId, selectedSchema || '')
  const { data: proceduresData = [], isLoading: proceduresLoading, error: proceduresError, isFetching: procFetching } = useProcedures(connectionId, selectedSchema || '')

  const isRefreshing = isSchemasRefetching || isTablesRefetching || mvFetching || fnFetching || procFetching

  // Separate tables and views
  const tablesList = tables.filter(t => t.type === 'table')
  const viewsList = tables.filter(t => t.type === 'view')

  const isLoading = isSchemasLoading || isTablesLoading || mvLoading || functionsLoading || proceduresLoading
  const hasError = schemasError || tablesError || mvError || functionsError || proceduresError

  // Get the first error message
  const errorMessage = schemasError?.message || tablesError?.message || mvError?.message || functionsError?.message || proceduresError?.message

  const handleRefresh = () => {
    invalidateSchemaQueries(queryClient, connectionId)
    // Also refresh connection health indicator
    queryClient.invalidateQueries({ queryKey: [...connectionKeys.all, 'health', connectionId] })
    // Also refresh AI schema cache
    refreshSchemaCache({ connectionId, schemas: selectedSchema ? [selectedSchema] : [] })
  }

  return (
    <div className="h-full flex flex-col">
      <div className="px-2 pt-2 space-y-2">
        <div className="flex gap-1 items-center">
          <SchemaSelector
            value={selectedSchema || ''}
            onChange={onSchemaChange}
            schemas={schemas}
            disabled={isSchemasLoading}
          />
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="shrink-0"
                  onClick={handleRefresh}
                  disabled={isRefreshing}
                >
                  <RefreshCw className={`h-2 w-2 ${isRefreshing ? 'animate-spin' : ''}`} />
                </Button>
              }
            />
            <TooltipContent side="bottom">
              Refresh
            </TooltipContent>
          </Tooltip>
          {onNewQuery && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="shrink-0 font-mono font-semibold"
                    onClick={() => onNewQuery()}
                  >
                    SQL
                  </Button>
                }
              />
              <TooltipContent side="bottom">
                New Query
              </TooltipContent>
            </Tooltip>
          )}
        </div>
        <SearchInput
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          onClear={() => setSearchQuery('')}
          size="sm"
        />
      </div>
      {hasError ? (
        <div className="flex-1 flex flex-col items-center justify-center text-destructive text-sm px-4 text-center gap-2">
          <div>Failed to load schema</div>
          {errorMessage && (
            <div className="text-xs text-muted-foreground max-w-full break-words">{errorMessage}</div>
          )}
          <div className="text-xs text-muted-foreground">Use the refresh button above to retry</div>
        </div>
      ) : isLoading ? (
        <div className="flex-1 flex items-center justify-center text-muted-foreground text-sm">
          Loading...
        </div>
      ) : (
        <ObjectTree
          tables={tablesList}
          views={viewsList}
          materializedViews={materializedViewsData}
          functions={functionsData}
          procedures={proceduresData}
          searchQuery={searchQuery}
          selectedObject={selectedObject}
          onObjectSelect={onObjectSelect}
          onObjectDoubleClick={onObjectDoubleClick}
          onViewSchema={onViewSchema}
          onGenerateSQL={onGenerateSQL}
          onExport={canExportToFile ? (schema, table) => setExportTable({ schema, table }) : undefined}
          onImport={canImportFromFile ? (schema, table) => setImportTarget({ kind: 'table', schema, table }) : undefined}
          onImportNew={canImportNewTable ? (schema) => setImportTarget({ kind: 'new', schema }) : undefined}
          onDump={canDumpToFile ? (schema, table) => setDumpTable({ schema, table }) : undefined}
          onMigrate={canMigrate ? (schema) => setMigrateFrom({ connectionId, schema: schema || undefined }) : undefined}
          schema={selectedSchema || ''}
          connectionId={connectionId}
        />
      )}
      {exportTable && (
        <ExportFileDialog
          connectionId={connectionId}
          source={{ kind: 'table', ...exportTable }}
          onClose={() => setExportTable(null)}
        />
      )}
      {importTarget && (
        <ImportFileDialog
          connectionId={connectionId}
          target={importTarget}
          onClose={() => setImportTarget(null)}
        />
      )}
      {dumpTable && (
        <DumpSqlFileDialog
          connectionId={connectionId}
          source={{ kind: 'table', ...dumpTable }}
          onClose={() => setDumpTable(null)}
        />
      )}
      {migrateFrom && (
        <DataMigrationDialog source={migrateFrom} onClose={() => setMigrateFrom(null)} />
      )}
      <div className="flex items-center justify-between border-t border-border px-2 py-1.5">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Audit Log"
                onClick={() => navigate(`/audit-log?connectionId=${connectionId}`)}
              >
                <ScrollText className="h-4 w-4" />
              </Button>
            }
          />
          <TooltipContent side="top">
            Audit Log
          </TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                className="text-xs text-muted-foreground outline-none cursor-default rounded focus-visible:ring-2 focus-visible:ring-ring"
              >
                v{__APP_VERSION__}
              </button>
            }
          />
          <TooltipContent side="top">
            Git commit {__GIT_COMMIT__}
          </TooltipContent>
        </Tooltip>
      </div>
    </div>
  )
}
