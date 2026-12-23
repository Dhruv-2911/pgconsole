# Project Guidelines

## Overview

pgconsole is a PostgreSQL management console with a React frontend and Express backend using ConnectRPC for API communication. It also exposes a remote MCP server (`server/mcp.ts`) so external AI agents get the same IAM-gated, audited database access as human users.

## Working Guidelines

### Plan Mode

When using plan mode, create the plan under `plans/` directory.

### Think Before Coding

**Don't assume. Don't hide confusion. Surface tradeoffs.**

Before implementing:
- State your assumptions explicitly. If uncertain, ask.
- If multiple interpretations exist, present them - don't pick silently.
- If a simpler approach exists, say so. Push back when warranted.
- If something is unclear, stop. Name what's confusing. Ask.

### Simplicity First

**Minimum code that solves the problem. Nothing speculative.**

- No features beyond what was asked.
- No abstractions for single-use code.
- No "flexibility" or "configurability" that wasn't requested.
- No error handling for impossible scenarios.
- If you write 200 lines and it could be 50, rewrite it.

Ask yourself: "Would a senior engineer say this is overcomplicated?" If yes, simplify.

### Surgical Changes

**Touch only what you must. Clean up only your own mess.**

When editing existing code:
- Don't "improve" adjacent code, comments, or formatting.
- Don't refactor things that aren't broken.
- Match existing style, even if you'd do it differently.
- If you notice unrelated dead code, mention it - don't delete it.

When your changes create orphans:
- Remove imports/variables/functions that YOUR changes made unused.
- Don't remove pre-existing dead code unless asked.

The test: Every changed line should trace directly to the user's request.

### Goal-Driven Execution

**Define success criteria. Loop until verified.**

Transform tasks into verifiable goals:
- "Add validation" → "Write tests for invalid inputs, then make them pass"
- "Fix the bug" → "Write a test that reproduces it, then make it pass"
- "Refactor X" → "Ensure tests pass before and after"

For multi-step tasks, state a brief plan:
```
1. [Step] → verify: [check]
2. [Step] → verify: [check]
3. [Step] → verify: [check]
```

### SQL Analysis: Use the Parser, Not Regex

**NEVER use regex to parse or analyze SQL. Always use `@libpg-query/parser`.**

The codebase has a full SQL parser in `src/lib/sql/`:
- `core.ts` - `parseSql()` returns typed AST with statement kinds and expressions
- `server/lib/sql-permissions.ts` - Example of proper parser usage

```typescript
// ❌ WRONG - Don't do this
const isSelect = sql.trim().toUpperCase().startsWith('SELECT')
const hasFunction = /pg_terminate_backend/i.test(sql)

// ✅ CORRECT - Use the parser
import { parseSql } from '@/lib/sql/core'  // server code: '../../src/lib/sql/core'
const parsed = await parseSql(sql)
const stmt = parsed.statements[0]
if (stmt.kind === 'select') { /* ... */ }
```

The parser handles:
- Comments, string literals, quoted identifiers
- Multi-statement SQL
- Nested expressions and subqueries
- All PostgreSQL syntax

**The one exception:** `server/lib/sql-file/lexer.ts` splits a SQL file into statements without
the parser. It works character by character, like psql's lexer, following quotes, dollar
quotes, comments and parentheses. It only finds where statements end; each statement then goes
through `parseSql` for its kind and permissions (SPEC-sql-files.md, decision 5). Don't add a
second splitter.

## Project Structure

```
/server              - Express backend with ConnectRPC services
  /ai                - AI prompts and vendor adapters
  /lib               - Config, auth, IAM, audit, SQL execution utilities
    /oauth           - OAuth providers (google, keycloak, okta, oidc)
  /services          - RPC service implementations
  mcp.ts             - Remote MCP server (mounted at /mcp)
/src                 - React frontend application
  /components        - React components
    /ui              - Reusable UI primitives (~50 components)
    /sql-editor      - SQL editor feature components
  /hooks             - Custom React hooks
  /lib               - Shared utilities
    /sql             - SQL parsing, formatting, autocomplete
      /autocomplete  - Autocomplete pipeline (8 modules)
  /gen               - Generated protobuf code (gitignored; `pnpm gen`, never hand-edit)
  /pages             - Page components
/desktop             - Electron desktop app (main process, preload, menus, app:// origin)
/build               - electron-builder resources (app icon)
/proto               - Protocol buffer definitions
/scripts             - Build scripts
/tests               - Test suite (SQL parser/format/autocomplete, IAM, audit, MCP, API)
/docs                - Mintlify documentation (.mdx)
/website             - Marketing site (Next.js, separate package; not in CI)
/worker/demo         - Cloudflare Worker for the demo (separate package; not in CI)
/dist/client         - Built frontend (Vite output)
/dist/server.mjs     - Built server (esbuild output)
/dist/desktop        - Built Electron main process and preload
/release             - Desktop packages (`pnpm desktop:pack`, `desktop:pack:deb`, `desktop:pack:win`; gitignored)
```

## Configuration

All configuration is done via `pgconsole.toml` (no environment variables required). See `docs/configuration/config.mdx` for the full reference. Source of truth for config fields: `server/lib/config.ts`.

### Provider Config Pattern

Both auth and AI providers use `[[array]]` of tables with a type/vendor discriminator:

```toml pgconsole.toml
# Auth providers — type discriminator, issuer_url required for keycloak/okta/oidc
[[auth.providers]]
type = "google"
client_id = "..."
client_secret = "..."

[[auth.providers]]
type = "keycloak"
client_id = "..."
client_secret = "..."
issuer_url = "https://keycloak.example.com/realms/myrealm"

# AI providers — vendor discriminator
[[ai.providers]]
id = "gpt4"
vendor = "openai"
model = "gpt-4o"
api_key = "sk-..."
```

**Types:** `AuthProviderConfig` (with `type` field) and `AIProviderConfig` (with `vendor` field) in `server/lib/config.ts`.

**Access:** Use `getAuthProvider(type)` to look up an auth provider by type. In OAuth route files, import `getAuthProvider` (not `getAuthConfig`).

### Config Docs Convention (`docs/configuration/config.mdx`)

When adding or updating config fields:
- **Section titles**: Human-readable (e.g., "Connections" not "`[[connections]]`")
- **Section order**: General → Labels → Connections → Authentication → Users → Groups → Access Control (IAM) → AI Providers
- **Each section**: Description → field table → TOML code example
- **Complete example** at top must follow the same section order
- **Required column**: Only mark `Yes` for required fields; leave cell empty for optional
- **Inline details**: Put formats/options in table descriptions, not separate subsections (e.g., SSL modes, timeout format)
- **Cross-reference**: Link to related docs pages and external references (e.g., PostgreSQL docs)
- **Config reference links**: When other docs reference config fields, link to `docs/configuration/config.mdx` with the specific anchor (e.g., `/configuration/config#users`, `/configuration/config#oauth-providers`), not a generic link to the whole page
- **Verify against source**: `server/lib/config.ts` is the canonical SSOT for all config fields. Always check it (`loadConfig`) for field names, types, and whether they're optional

### Docs Screenshot Convention

- **Format**: WebP (`.webp`), quality 90, dimensions 1440x900 (1x)
- **Location**: `docs/images/` mirroring the `docs/` structure (e.g., `docs/images/features/sql-editor/`)
- **Reference**: `![Alt text](/images/features/<feature>/<image>.webp)`
- **Tool**: Use `/take-doc-screenshots` skill to capture screenshots from the running app
- **Prerequisites**: `pnpm dev` running, `shot-scraper` + `cwebp` installed

## Permission System (IAM)

### Permission Levels

Seven permission levels control what users can do per connection:

| Permission | Operations | Use Case |
|------------|------------|----------|
| `explain` | EXPLAIN | View query plans |
| `read` | SELECT, SHOW | Query execution |
| `execute` | CALL | Stored procedure execution |
| `export` | Export menu, Export…, Export Query to File…, Dump SQL File…, Data Migration (source) | Data export (the grid's rows; whole tables and queries to a file and SQL dumps in the desktop app; rows leaving a migration's source) |
| `write` | INSERT, UPDATE, DELETE, COPY, Import…, Data Migration (target) | Data modification (Import… loads a file into a table in the desktop app) |
| `ddl` | CREATE, ALTER, DROP, Import into New Table… (with `write`), Data Migration's structure (target, with `write`) | Schema changes |
| `admin` | Role/database management, dangerous functions | Database administration |

Permissions are **disjoint** (not hierarchical). A query like `SELECT pg_terminate_backend(123)` requires both `read` AND `admin`.

### Backend SQL Permission Detection

The server uses `@libpg-query/parser` to detect required permissions from SQL:

```
server/lib/sql-permissions.ts
├── getRequiredPermission(kind)     → Maps statement type to permission
├── extractFunctionsFromStatement() → Extracts function calls from AST
├── getFunctionPermission(name)     → Looks up function permission
└── detectRequiredPermissions(sql)  → Returns Set<Permission>
```

**Statement → Permission mapping:**
- `explain`: EXPLAIN
- `read`: SELECT, SHOW, SET, BEGIN/COMMIT
- `execute`: CALL
- `write`: INSERT, UPDATE, DELETE, COPY
- `ddl`: CREATE/ALTER/DROP TABLE/VIEW/INDEX/FUNCTION, GRANT, REVOKE
- `admin`: CREATE/DROP ROLE, CREATE/DROP DATABASE, ALTER SYSTEM

**Function permissions** are defined in `src/lib/sql/pg-system-functions.ts`:
- Most functions: `read`
- `pg_cancel_backend`, `pg_terminate_backend`: `admin`

**Safety:** Unparseable SQL defaults to `admin` permission.

### Frontend Permission Hook

Use `useConnectionPermissions` hook to check permissions in components:

```tsx
import { useConnectionPermissions } from '@/hooks/usePermissions'

function MyComponent({ connectionId }: { connectionId: string }) {
  const { hasWrite, hasDdl, hasAdmin, hasExplain, hasExport } = useConnectionPermissions(connectionId)

  return (
    <>
      {hasExplain && <Button onClick={handleExplain}>Explain</Button>}
      {hasExport && <Button onClick={handleExport}>Export</Button>}
      {hasWrite && <Button onClick={handleEdit}>Edit</Button>}
      {hasDdl && <Button onClick={handleAlter}>Alter Table</Button>}
      {hasAdmin && <Button onClick={handleTerminate}>Terminate</Button>}
    </>
  )
}
```

### Permission Gating Patterns

**Pattern 1: Direct gating in initiating components**
```tsx
// Gate buttons/actions that start write operations
{hasWrite && <Button onClick={handleDelete}>Delete</Button>}
```

**Pattern 2: Callback-based gating for child components**
```tsx
// Parent passes callbacks only when permitted
<ChildComponent
  onEdit={hasWrite ? handleEdit : undefined}
  onDelete={hasWrite ? handleDelete : undefined}
/>

// Child renders based on callback presence
{onEdit && <Button onClick={onEdit}>Edit</Button>}
```

**Pattern 3: Context-aware gating**
```tsx
// Disable features for read-only result types (e.g., EXPLAIN)
const isExplainResult = sql?.trim().toUpperCase().startsWith('EXPLAIN')
{hasWrite && !isExplainResult && <Button>Edit</Button>}
```

### Currently Gated Operations

**Backend (server-side enforcement):**

| Endpoint | Permission Detection |
|----------|---------------------|
| `ExecuteSQL` | Parsed from SQL (statement + functions) |
| `TerminateSession` | `admin` |
| `ExportToFile` | Table: `read` + `export`; query: parsed from SQL + `export` |
| `PreviewImportFile` | `write` |
| `ImportFromFile` | `write`; a new table also `ddl` |
| `RunSqlFile` | Each statement's own, parsed from SQL and checked before it runs |
| `DumpToFile` | `read` + `export` |
| `ListMigrationTables` | Any permission on the connection |
| `PlanMigration`, `MigrateData` | Source: `read` + `export`. Target: `write`, plus `ddl` when it copies structure or recreates a table (Plan reports a missing one as a problem) |
| MCP tools (`server/mcp.ts`) | Per-agent IAM (`getAgentPermissions`) + parsed SQL, re-checked per connection |

**Frontend (UI gating):**

| Component | Operation | Permission |
|-----------|-----------|------------|
| QueryResults.tsx | Add/Edit/Delete/Duplicate rows | `hasWrite` |
| QueryResults.tsx | Context menu actions | `hasWrite` |
| QueryResults.tsx | Double-click to edit | `hasWrite` |
| QueryResults.tsx | JSON modal save | `hasWrite` |
| FunctionSchemaContent.tsx | Edit function definition | `hasDdl` |
| ProcessesModal.tsx | Terminate process | `hasAdmin` |
| EditorArea.tsx | Explain button and context menu | `hasExplain` |
| QueryResults.tsx | Export to CSV button | `hasExport` |
| ObjectSidebar.tsx | Export… for tables (desktop app only) | `hasExport` |
| QueryResults.tsx | Export Query to File… (desktop app only) | `hasExport` |
| ObjectSidebar.tsx | Import… for tables (desktop app only) | `hasWrite` |
| ObjectSidebar.tsx | Import into New Table… on the Tables heading (desktop app only) | `hasWrite` + `hasDdl` |
| SqlFileCommands.tsx | File → Run SQL File… (desktop app only) | `hasRead`, then the backend checks each statement |
| SqlFileCommands.tsx, ObjectSidebar.tsx | File → Dump SQL File…, Dump SQL File… for tables (desktop app only) | `hasRead` + `hasExport` |
| ObjectSidebar.tsx | Data Migration… on the Tables heading (not in the demo) | `hasRead` + `hasExport`; the dialog lists only targets with `write` |

### Adding New Gated Features

When adding features that modify data:
1. Identify the permission level needed (write/ddl/admin)
2. Use `useConnectionPermissions` in the component
3. Gate UI elements with the appropriate permission
4. For child components, pass callbacks conditionally
5. Consider context (e.g., EXPLAIN results should be read-only)

## Technology Stack

### Frontend
- **Framework**: React 19 with TypeScript
- **Build**: Vite (rolldown-vite)
- **Styling**: Tailwind CSS v4
- **UI Base**: @base-ui/react
- **Icons**: lucide-react
- **Routing**: react-router-dom v7
- **Data Fetching**: TanStack React Query
- **Editor**: CodeMirror 6
- **SQL Parsing**: @libpg-query/parser (WASM)

### Backend
- **Framework**: Express 5
- **RPC**: ConnectRPC
- **Database**: postgres.js (postgres), pg
- **Auth**: jose (JWT)
- **Config**: smol-toml

## Frontend Architecture

### Key Directories

- `src/components/sql-editor/` - Main editor feature
  - `SQLEditorLayout.tsx` - Main container with resizable panels
  - `QueryEditor.tsx` - CodeMirror-based SQL editor
  - `QueryResults.tsx` - Results grid with inline editing
  - `ContextPanel.tsx` - Right panel for object details
  - `hooks/useEditorTabs.ts` - Tab state management
  - `hooks/useResultTabGridState.ts` - Each result tab's staged edits and filter, held by `EditorArea` so they outlive `QueryResults`
  - `schema/` - Schema display components (tables, views, functions)

- `src/lib/` - Shared utilities
  - `connect-client.ts` - ConnectRPC client setup
  - `schema-store.ts` - In-memory schema cache (Map-based)
  - `staged-changes.ts` - DML change tracking for inline editing

- `src/lib/sql/` - SQL tooling
  - `core.ts` - `parseSql()` (libpg-query AST)
  - `autocomplete/` - 8-module autocomplete pipeline
  - `format.ts` - SQL formatting

- `src/components/sql-editor/` - CodeMirror extensions
  - `pg-highlight.ts` - Syntax highlighting
  - `pg-lint.ts` - Error detection
  - `pg-signature-help.ts` - Function signature tooltips

### State Management

**Server State**: TanStack React Query with query keys pattern `[resource, id, params]`

**Local State**: Custom hooks with localStorage persistence
- Tab content/state → `pgconsole-editor-{connectionId}`
- Layout (panel sizes) → `pgconsole-layout-{connectionId}`

**Schema Cache**: Non-React `schemaStore` object (connection-scoped Map)

### Editor Tab System

```typescript
type EditorTab = QueryTab | SchemaTab

interface QueryTab {
  type: 'query'
  id: string
  name: string
  content: string
}

interface SchemaTab {
  type: 'schema'
  id: string
  name: string
  schema: string
  table: string
  objectType?: 'table' | 'view' | 'materialized_view' | 'function' | 'procedure'
}
```

## UI Component Library

Located in `src/components/ui/`. Always use these instead of plain HTML elements.

### Form Controls
- `input.tsx`, `textarea.tsx`, `select.tsx`
- `checkbox.tsx`, `checkbox-group.tsx`, `radio-group.tsx`
- `switch.tsx`, `slider.tsx`, `number-field.tsx`

### Buttons & Interactive
- `button.tsx`, `toggle.tsx`, `toggle-group.tsx`

### Layout
- `card.tsx`, `separator.tsx`, `sheet.tsx`, `sidebar.tsx`
- `scroll-area.tsx`, `tabs.tsx`, `accordion.tsx`, `collapsible.tsx`

### Dialogs & Overlays
- `dialog.tsx`, `alert-dialog.tsx`, `popover.tsx`, `tooltip.tsx`

### Feedback
- `alert.tsx`, `toast.tsx`, `progress.tsx`, `spinner.tsx`, `skeleton.tsx`

### Data Display
- `table.tsx`, `badge.tsx`, `avatar.tsx`, `kbd.tsx`

### Advanced
- `combobox.tsx`, `autocomplete.tsx`, `command.tsx`

**Usage:**
```tsx
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/components/ui/select'
```

## Server Architecture

### Auth Routes (`/server/auth-routes.ts`)
- `POST /api/auth/login` - Basic auth
- `GET /api/auth/session` - Current session
- `POST /api/auth/logout` - Logout
- `GET /api/auth/providers` - List providers
- OAuth: `/api/auth/{google,keycloak,okta,oidc}` + `/callback` (one router per provider in `server/lib/oauth/`)

### ConnectRPC Services

**ConnectionService** (`/server/services/connection-service.ts`)
- `ListConnections` - List all configured connections
- `GetConnection` - Get connection details by ID
- `TestConnection` - Test connection with latency measurement
- `ListServerDatabases` - Settings mode: one saved server's databases (IAM-filtered) for the header's Database dropdown; discovers that server at most once per launch, then returns its saved list

**QueryService** (`/server/services/query-service.ts`)
- `ExecuteSQL` - Execute SQL (streaming: the PID first, then the rows in batches of 1,000 rows or about 1 MB with the columns in the first, then the counts; returns affected rows for DML). Values are PostgreSQL's text, as psql shows them (`createClient(details, user, { text: true })`); `collectExecuteSQL` in `src/hooks/useQuery.ts` puts the batches back together
  - A result of more than 10,000 rows (`RESULT_PAGE_ROWS`) stays in the backend (`server/lib/result-store.ts`, spec: `SPEC-result-paging.md`). ExecuteSQL sends its first 10,000 rows and a `result_id`.
- `FetchResultRows` - A page of a kept result, after the grid's sort and filter over all its rows (rules shared in `src/lib/result-rows.ts`). It needs `read` and is checked on every fetch. Only the user who ran the query can fetch it, on the same connection. Fetches aren't audited again. A result that's gone gives NotFound.
- `ReleaseResult` - Lets a kept result go when its result tab or editor tab closes, or its query runs again (one path: `releaseGoneResults` in `useEditorTabs.ts` releases whatever no result tab shows any more). The store also drops a result after 1 hour unused, and drops the least recently used results once their estimated V8 size passes 1 GB.
- `CancelQuery` - Cancel running query by PID
- `GetSchemas` - List schemas
- `GetTables` - List tables in schema
- `GetColumns` - Get columns for table (with metadata)
- `GetTableInfo` - Full table metadata (size, row count, etc.)
- `GetIndexes`, `GetConstraints`, `GetTriggers` - Table structure
- `GetPolicies`, `GetGrants` - Security info
- `GetMaterializedViews`, `GetFunctions`, `GetProcedures` - Object lists
- `GetFunctionInfo` - Function/procedure details with definition
- `GetFunctionDependencies` - Objects a function depends on
- `GetActiveSessions`, `TerminateSession` - Process list / kill (`admin`)
- `GetAuditLogEntries`, `GetSystemAuditLogEntries`, `AuditExport` - Audit log (per-connection, instance-level, export)
- `ExportToFile` - Desktop app only: writes a table, or a single `SELECT`'s rows, to the file a Save-dialog token names (streams progress; audited)
- `PreviewImportFile`, `ImportFromFile` - Desktop app only: the first rows and guessed types of the file an Open-dialog token names; then its rows into a new or existing table, by append, replace or upsert (streams progress; audited)
- `RunSqlFile` - Desktop app only: runs the SQL file an Open-dialog token names (`sql-file`; 30 minutes; the run uses it up). One transaction, or each statement on its own, stopping at the first error or continuing past it. Streams progress, then the counts and up to 1,000 errors with their lines. Audited once (`sql.file`).
- `DumpToFile` - Desktop app only: `pg_dump` writes a database, a schema or a table as plain SQL to the file a Save-dialog token names. It's portable by default (`--no-owner --no-privileges`). Streams what it's dumping; audited (`data.dump`).
- `ListMigrationTables`, `PlanMigration`, `MigrateData` - Data migration (both versions, not the demo): a connection's tables; what a migration would do and what stops it (read-only); then the copy in one target transaction, streaming progress and each table's result. Audited on both connections (`data.migrate`).

**AIService** (`/server/services/ai-service.ts`)
- `ListAIProviders` - List configured AI providers
- `GenerateSQL` - Generate SQL from natural language
- `ExplainSQL` - Explain SQL query in plain language
- `FixSQL` - Fix SQL syntax errors
- `RewriteSQL` - Rewrite and optimize SQL
- `RefreshSchemaCache` - Refresh cached schema info
- `AssessChangeRisk` - AI risk assessment of a pending change

Prompts live in `server/ai/prompts.ts` (server) and `src/lib/ai/prompts.ts` (frontend); see `docs/AI_PROMPTS.md` for the map. Vendors (`server/ai/vendors.ts`): `openai`, `anthropic`, `google`, `openai-compatible`.

**Schema Caching for AI** (`/server/lib/schema-cache.ts`)

AI features use a backend schema cache to avoid expensive database queries on every request. Schema cache includes:
- Tables, views, materialized views (name, type, comments)
- Columns (name, type, nullable, defaults, comments)
- Constraints (primary keys, foreign keys, unique, check)
- Indexes (name, columns, unique flag)

Cache behavior:
- Automatically populated on first AI request
- Stored in-memory per connection and set of schemas (a description of `shop` never answers a request about `hr`)
- Frontend can trigger refresh via `RefreshSchemaCache` RPC, which drops all of the connection's descriptions
- Shared across all AI operations (GenerateSQL, ExplainSQL, etc.)

**SettingsService** (`/server/services/settings-service.ts`, settings mode) also has `GetPgDumpPath` and `SavePgDumpPath`: the `pg_dump` path in Settings → Tools. Only the desktop app can save one: saving runs the file with `--version` and refuses anything that isn't `pg_dump`.

### Config (`/server/lib/config.ts`)
- `loadConfig(path?)` - Load and validate TOML
- `getConnections()`, `getConnectionById(id)`
- `getAuthConfig()`, `isAuthEnabled()`
- `getAuthProvider(type)` - Find auth provider by type (`'google'`, `'keycloak'`, `'okta'`, `'oidc'`)
- `getAgentByToken(token)` - Resolve an MCP agent (`[[agents]]` in config)
- `getExternalUrl()`

### MCP Server (`/server/mcp.ts`)
- Streamable HTTP at `/mcp`, stateless; `Authorization: Bearer <token>` identifies an agent
- Agents are service accounts (`agent:<id>` IAM rules) or delegated on behalf of a user (inherit that user's grant, narrowed by optional caps)
- Tools: `list_connections`, `list_objects`, `describe_table`, `explain_query`, `query`, `write_data`, `run_ddl` — tool list is filtered per agent
- Must reuse the shared IAM → `detectRequiredPermissions` → `server/lib/execute-sql.ts` → `auditSQL` path; never add an execution path that skips any step
- Results capped at `MCP_MAX_RESULT_ROWS` (`src/lib/constants.ts`)
- User docs: `docs/features/mcp-server.mdx`

### Audit Log (`/server/lib/audit.ts`)
- `auditLogin`, `auditLogout`, `auditSQL`, `auditExport`, `auditImport` record events; every SQL execution path (RPC and MCP) must call `auditSQL`
- A run of a SQL file is one `sql.file` event (`auditSqlFile`), not one per statement (SPEC-sql-files.md, decision 6). It's unsuccessful when any statement failed, even when the run continued past the error.
- `data.dump` (`auditDump`) records one dump. `data.migrate` (`auditMigration`) records one migration twice, once on each connection, each naming the other side.
- `listAuditEvents(connectionId)` / `listSystemAuditEvents()` back the audit RPCs

## SQL Autocomplete Pipeline

Located in `src/lib/sql/autocomplete/`. Eight modular components:

1. `tokenizer.ts` - Lexical analysis of SQL
2. `parser.ts` - Error-tolerant SQL parsing
3. `section-detector.ts` - Context detection (SELECT_COLUMNS, FROM, WHERE, etc.)
4. `scope-analyzer.ts` - Table aliases, CTEs, available columns
5. `candidate-generator.ts` - Generate completions based on context
6. `ranker.ts` - Rank by relevance and match type
7. `pipeline.ts` - Orchestrate the pipeline
8. `types.ts` - Shared type definitions

## Development

```bash
cp pgconsole.example.toml pgconsole.toml  # One-time: dev server reads ./pgconsole.toml (gitignored)
pnpm dev              # Full dev (gen + server + vite)
pnpm gen              # Regenerate src/gen/ from proto/ (run after any .proto change)
pnpm build            # Production build (gen + server + tsc -b + vite)
pnpm build:server     # Server only
pnpm lint             # ESLint
npx tsc -b            # Type check (requires src/gen/ — run pnpm gen first)
pnpm test --run       # All vitest suites, single run (plain `pnpm test` may start watch mode)
pnpm test:parser      # SQL parser tests
pnpm test:format      # SQL formatter tests
pnpm test:autocomplete # Autocomplete pipeline tests
pnpm test:fixture     # Regenerate parser test fixtures
pnpm test:api         # API tests with Hurl (needs `pnpm build` + hurl installed)
pnpm build:desktop    # pnpm build + bundle desktop/ → dist/desktop/{main,preload}.cjs
pnpm desktop          # build:desktop, then open the desktop app
pnpm desktop:pack     # build:desktop, then an unpacked Linux app in release/linux-unpacked/
pnpm desktop:pack:deb # build:desktop, then release/pgconsole_<version>_amd64.deb
pnpm desktop:pack:win # build:desktop, then release/pgconsole-Setup-<version>.exe (on Windows; the release workflow runs it)
pnpm desktop:smoke --exe <app> --out <dir>  # smoke test a packaged app (Linux: under xvfb-run, needs a database; see the script)
tests/desktop-smoke/check-deb.sh <deb>      # install the .deb in clean Ubuntu 22.04/24.04 and Debian 12 containers; ldd finds every library
node tests/desktop-smoke/update.mjs --exe <app> --next <folder> --out <dir>  # update test against a local feed (Linux: the .deb build's release/linux-unpacked; --install only in CI)
pnpm exec electron-builder --config tests/desktop-smoke/next-version.config.cjs --linux deb --x64 --publish never  # the next patch version, into release/next/
```

**CI (`.github/workflows/ci.yml`) only runs `pnpm build` and `pnpm test:api`.** Vitest suites and lint are not run in CI, so run `pnpm test --run` and `pnpm lint` locally before opening a PR.

### Dev Mode
- Frontend: Vite dev server (port 5173) with proxy to backend
- Backend: esbuild watch + Node.js watch (port 9876)
- Proxy routes: `/api/*`, `/connection.v1.*`, `/query.v1.*`, `/ai.v1.*` → `:9876`

### Production
- Server serves frontend from `dist/client`
- Single process on PORT (default 9876)

### Desktop App (`desktop/`, spec: `SPEC-desktop-shell.md`)
- `main.ts` forks `dist/server.mjs --desktop --data-dir <data>` in an Electron utility process. The data key and a per-launch token go over its message port, never argv or env.
- The window loads `app://pgconsole`; `app-protocol.ts` forwards each request to the backend (`127.0.0.1`, random port) with the token, so frontend code must keep using relative URLs.
- Data folder: `~/.config/pgconsole` on Linux, `%APPDATA%\pgconsole` on Windows; `PGCONSOLE_DESKTOP_DATA_DIR` overrides it for tests.
- Unit tests cover the Electron-free modules (`tests/desktop-*.test.ts`); run the app headless with `xvfb-run -a`.
- Ubuntu 24.04: Electron's sandbox needs the AppArmor profile `/etc/apparmor.d/pgconsole-dev` (user namespaces for this repo's Electron and `release/linux-unpacked/pgconsole`). The `.deb` installs its own profile `/etc/apparmor.d/pgconsole` for `/opt/pgconsole/pgconsole`. Never pass `--no-sandbox`.
- Packaging (`electron-builder.config.cjs`, specs: `SPEC-release-windows.md`, `SPEC-release-linux.md`) ships only the packages the server bundle leaves external, and their dependencies (`scripts/runtime-packages.cjs` reads the `external: [...]` list in `scripts/build-server.mjs`; keep that list a literal, upstream's scripts parse it too).
- Version: the desktop app has its own version line (`0.1.0` first). A release tag must be `v` + the `package.json` version (`scripts/check-release-tag.mjs`).
- Windows installer: `build/installer.nsh` grants ALL APPLICATION PACKAGES (`S-1-15-2-1`) read access to the install folder. Without it, a folder that inherits an AppContainer package entry (some PCs have one on `AppData\Local\Programs`) stops Electron at startup with no window; the Windows CI job installs under such a folder.
- The `.deb`'s `Depends` adds `libgbm1` and `libasound2t64 | libasound2` to electron-builder's defaults; after an Electron upgrade, rerun `check-deb.sh`.
- Exports to a file (spec: `SPEC-data-export.md`): `desktop/export-file.ts` shows the Save dialog for the app window's own page and gives the backend the path under a one-time token (`export-file` message, acknowledged before the page gets the token; 10 minutes, usable once). `server/lib/export-file.ts` reads with a 1,000-row cursor in a `READ ONLY` transaction, writes `<file>.part` and renames it on completion; cancel stops at the next batch and rolls back. The writers in `src/lib/export/` are shared with the grid's Export menu. The PGlite stand-in serves every client with one session, so a client that disconnects inside a transaction leaves it open for the next.
- Theme: View → Theme (System, Light, Dark) sets `nativeTheme.themeSource` and `<data>/theme.json` (`desktop/theme.ts`); the page keeps its own copy in localStorage (`pgconsole-theme`, `src/hooks/useTheme.ts`) and the two stay in step over the preload. `index.html` sets `<html class="dark">` before first paint. Colours come from the CSS variables in `src/index.css` (`bg-background`, `text-muted-foreground`, `text-destructive`, …), not fixed Tailwind colours; CodeMirror's theme is `src/components/sql-editor/cm-theme.ts`.
- Imports from a file (spec: `SPEC-data-import.md`): `desktop/import-file.ts` shows the Open dialog and gives the backend the path the same way (`import-file` message; 30 minutes; the preview only looks the token up, the import uses it up). `server/lib/import-file.ts` reads the file with `server/lib/import/` (our own CSV/TSV parser; Excel streamed with `saxes` and `zlib`; JSON read whole, up to 50 MB), guesses a new table's types from the first 1,000 rows, and loads batches (1,000 rows or 1 MB) of `INSERT … SELECT FROM unnest(…)` in one transaction, with a savepoint per batch to find a bad value's row and column. Replace deletes the rows first; a new table is created in the same transaction. Not `COPY`: postgres.js 3.4 never settles a `COPY FROM STDIN` the server rejects. Cancel stops between batches and rolls back. The backend never writes the file.
- SQL files (spec: `SPEC-sql-files.md`):
  - **Editor files:** File → Open…, Save and Save As… are handled in the main process (`desktop/sql-files.ts`, `desktop/sql-file-io.ts`). Files up to 2 MB, UTF-8 only, with their line endings and BOM kept. Saving writes a `.part` file and renames it. A file changed on disk asks before it's overwritten. The page can only write paths chosen in a dialog (`<data>/sql-files.json`). Tabs tied to files are in `src/lib/sql-file-tabs.ts`.
  - **Running files:** `server/lib/sql-file/` (`lexer.ts`, `copy-text.ts`, `run.ts`) runs `COPY … FROM stdin` data through the import's batched `INSERT`, skips `\restrict` and `\unrestrict`, and stops at any other psql command (such as `\connect`). The session is `createClient(…, { session: true })`.
  - **Dumps:** `server/lib/dump-file.ts` runs the `pg_dump` that `server/lib/pg-tools.ts` finds. That's a Settings path first if it's new enough, else the newest suitable one: on Windows, the bundled one in `<resources>/pg/bin` (19, from EDB's zip, pinned in `scripts/pg-windows.json` and checked by `scripts/check-pg-windows-deps.mjs`); on Linux, under `/usr/lib/postgresql/<major>/bin` (`pg_wrapper` is skipped). The `.deb` recommends `postgresql-client`.
  - **Newer `pg_dump`, older server:** `pg_dump` 17+ writes `SET transaction_timeout = 0` even for an older server. The runner skips a `SET` of a setting the server doesn't have (`VariableSetStmt` `VAR_SET_VALUE`/`VAR_SET_DEFAULT`, a name without a dot), in both modes, and the last `RunSqlFileResponse` lists them (`skipped`: line and setting) for the end notice. It asks with `SHOW "name"` (42704: no such setting), once per name, under a savepoint in a transaction; not `current_setting(name, true)`, whose `SELECT` takes a snapshot (a later `SET TRANSACTION` fails) and raises 42501 for a setting the role can't read. Spec decision 9.
- Data migration (spec: `SPEC-data-migration.md`): `server/lib/migration/` reads the source's catalog (`catalog.ts`), builds DDL (`ddl.ts`; names quoted by `quoteIdent`, literals by `quote_literal` in the catalog query) and a plan (`plan.ts`). It copies (`run.ts`) from one `REPEATABLE READ READ ONLY` source transaction into one target transaction, using the import's `insertSql`. Tools → Data Migration… sends the `data-migration` menu command; `src/App.tsx` opens `DataMigrationDialog` over any page.
- Updates (spec: `SPEC-release-autoupdate.md`): `updater.ts` (electron-updater, bundled into `main.cjs`) checks the fork's published GitHub Releases once at startup and from Help → Check for Updates…; nothing downloads before the user clicks Install. Rules and `updates.json` (setting, 7-day Remind me later) are in `update-policy.ts`. Only installs update themselves: Windows, and the `.deb` (electron-builder writes `resources/package-type`); Linux installs with one `apt install` behind `pkexec`. `publish: github` in `electron-builder.config.cjs` writes `resources/app-update.yml` and `release/latest*.yml`; every pack script keeps `--publish never`. Events go to `logs/updater.log`.
- Never run the update test with `--install` on a desktop: the real `pkexec` prompt would appear and install system-wide. Without it, stand-ins for `pkexec`/`sudo` fail like a cancelled prompt. The smoke test turns the startup check off in its data folder.
- `.github/workflows/release.yml` (this fork): on `feat/**` pushes and `v*` tags, job `windows` (`windows-2025`) runs vitest, builds the NSIS installer, installs it silently, runs `tests/desktop-smoke/smoke.mjs` against it and uninstalls; job `linux` (`ubuntu-24.04`) does the same with the `.deb` (plus `check-deb.sh`, with the userns restriction on, and LibreOffice converting the smoke test's Excel export to CSV to compare with its CSV export, and saving `tests/desktop-smoke/import-fixture.csv` as `.xlsx` for the smoke test to import). Both jobs then update the installed app to the next patch version with `update.mjs --install` (Linux: the runner gets `pkexec` and a polkit rule that lets it run without a password; the journal must show `pkexec` ran `apt install`). A `v*` tag then makes one draft GitHub release with both packages, `latest.yml`, `latest-linux.yml` and the installer's `.blockmap` (SHA-512s checked); a person publishes it, and only then do installed apps see it. `.gitattributes` keeps `SPEC-*.md`, `CAPABILITY-MAP.md`, `tasks/` and `plans/` out of its source archives. `ci.yml` still doesn't build the desktop app; `tsc -b` type-checks `desktop/`.

## Code Style

- Functional components with hooks
- Type imports: `import type { ... }`
- Tailwind utility classes for styling
- Keep components focused and composable
- Use existing UI components from `src/components/ui/`
- Use `clsx` and `tailwind-merge` for conditional classes

## Key Files

### Configuration
- `pgconsole.toml` - Application configuration
- `vite.config.ts` - Frontend build config
- `scripts/build-server.mjs` - Server build config

### Backend
- `server/index.ts` - Server entry point
- `server/lib/config.ts` - Config parsing and validation
- `server/lib/iam.ts` - Permission checking (requirePermission, getUserPermissions)
- `server/lib/sql-permissions.ts` - SQL permission detection using parser
- `server/lib/schema-cache.ts` - Backend schema cache for AI features
- `server/auth-routes.ts` - Auth endpoints
- `server/services/query-service.ts` - Core query execution
- `server/services/connection-service.ts` - Connection management
- `server/services/ai-service.ts` - AI-powered SQL features
- `server/mcp.ts` - Remote MCP server for external agents
- `server/lib/audit.ts` - Audit event recording
- `server/lib/execute-sql.ts` - Shared SQL execution (transaction wrapping, error formatting) for RPC and MCP
- `server/lib/export-file.ts` - File exports (desktop): token registry, read-only cursor, `.part` file
- `server/lib/import-file.ts` - File imports (desktop): preview, batched `INSERT` in one transaction; readers in `server/lib/import/`
- `server/lib/result-store.ts` - Large query results kept for the grid's pages (owner and connection check, 1 hour, 1 GB least recently used)
- `server/lib/sql-file/` - Running SQL files (desktop): statement-boundary lexer, `COPY` text decoding, the runner
- `server/lib/dump-file.ts`, `server/lib/pg-tools.ts` - Dumps with `pg_dump` (desktop) and finding a suitable `pg_dump`
- `server/lib/migration/` - Data migration: catalog reader, DDL builder, plan, run

### Frontend
- `src/App.tsx` - Route setup and auth redirect
- `src/components/sql-editor/SQLEditorLayout.tsx` - Main editor container
- `src/components/sql-editor/hooks/useEditorTabs.ts` - Tab state machine
- `src/lib/connect-client.ts` - RPC client setup
- `src/lib/schema-store.ts` - Schema caching
- `src/lib/sql/autocomplete/pipeline.ts` - Autocomplete orchestration

### Protocol Buffers
- `proto/connection.proto` - Connection service definition
- `proto/query.proto` - Query service definition (source of truth for the RPC list)
- `proto/ai.proto` - AI service definition
