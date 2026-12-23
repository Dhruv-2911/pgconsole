import { execFile } from 'child_process'
import { existsSync } from 'fs'
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'fs/promises'
import { randomBytes } from 'crypto'
import os from 'os'
import path from 'path'
import { promisify } from 'util'
import postgres from 'postgres'
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { Code, ConnectError, type HandlerContext } from '@connectrpc/connect'
import type { PartialMessage } from '@bufbuild/protobuf'
import { DumpToFileRequest, type DumpToFileResponse } from '../src/gen/query_pb'
import '../server/connect'
import { queryServiceHandlers } from '../server/services/query-service'
import { createExportFileRegistry, setExportFileRegistry, type ExportFileRegistry } from '../server/lib/export-file'
import { dumpToFile, type DumpContent, type DumpScope } from '../server/lib/dump-file'
import { PgDumpNotFoundError, setBundledPgDump } from '../server/lib/pg-tools'
import { runSqlFile } from '../server/lib/sql-file/run'
import { loadConfigFromString } from '../server/lib/config'
import { initSettingsStore, resetSettingsStoreForTest, setPgDumpPath } from '../server/lib/settings/store'
import { clearAuditEventsForTest, listAuditEvents } from '../server/lib/audit'
import { startDemoDatabase, stopDemoDatabase } from '../server/lib/demo'
import { installedMajors, startCluster, type ScratchCluster } from './pg-cluster'

const run = promisify(execFile)
const GUEST = { email: 'guest', name: 'Guest' }
let tmp: string
let registry: ExportFileRegistry

function context(signal: AbortSignal, user: { email: string; name: string } = GUEST): HandlerContext {
  return { values: new Map([['user', user]]), signal } as unknown as HandlerContext
}

// A token for a file in the test folder, as the desktop app's Save dialog would send it.
function chooseFile(name: string): { token: string; filePath: string } {
  const token = randomBytes(32).toString('base64url')
  const filePath = path.join(tmp, name)
  registry.add(token, filePath)
  return { token, filePath }
}

async function runDump(
  req: PartialMessage<DumpToFileRequest>,
  options: { signal?: AbortSignal; user?: { email: string; name: string }; onResponse?: (res: PartialMessage<DumpToFileResponse>) => void } = {},
) {
  const responses: PartialMessage<DumpToFileResponse>[] = []
  const stream = queryServiceHandlers.dumpToFile!(new DumpToFileRequest(req), context(options.signal ?? new AbortController().signal, options.user))
  for await (const res of stream) {
    responses.push(res)
    options.onResponse?.(res)
  }
  return responses
}

async function failure(promise: Promise<unknown>): Promise<ConnectError> {
  try {
    await promise
  } catch (err) {
    return ConnectError.from(err)
  }
  throw new Error('expected the dump to fail')
}

const database = { scope: 'database', content: 'structure_and_data' }

// ---- A stand-in pg_dump, on PGlite: arguments, environment, failure, cancel, tokens, IAM, audit

describe.skipIf(process.platform === 'win32')('DumpToFile with a stand-in pg_dump', () => {
  let port: number

  // Records its arguments, environment and process ID; writes the file pg_dump was told to,
  // with --verbose lines on stderr. 'fail' stops with pg_dump's error lines; 'hang' waits.
  // It opens its output first, as pg_dump does, so the file exists by the first progress line.
  async function fakePgDump(mode: 'ok' | 'slow' | 'fail' | 'hang' = 'ok'): Promise<string> {
    const file = path.join(tmp, 'bin', `pg_dump-${mode}`)
    await run('mkdir', ['-p', path.dirname(file)])
    await writeFile(file, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "pg_dump (PostgreSQL) 99.0"; exit 0; fi
echo $$ > "${tmp}/bin/pid"
printf '%s\\n' "$@" > "${tmp}/bin/args"
env > "${tmp}/bin/env"
for arg in "$@"; do case "$arg" in --file=*) out="\${arg#--file=}";; esac; done
printf -- '-- a dump\\n' > "$out"
echo 'pg_dump: reading schemas' >&2
echo 'pg_dump: creating TABLE "public.orders"' >&2
${mode === 'slow' ? 'sleep 0.3' : ''}
${mode === 'fail' ? `echo 'pg_dump: error: query failed: ERROR:  permission denied for table orders' >&2
echo 'pg_dump: detail: Query was: LOCK TABLE public.orders IN ACCESS SHARE MODE' >&2
exit 1` : ''}
${mode === 'hang' ? `echo 'pg_dump: dumping contents of table "public.big"' >&2
exec sleep 60` : ''}
exit 0
`)
    await chmod(file, 0o755)
    setBundledPgDump(file)
    return file
  }

  const recorded = async (name: 'args' | 'env') => (await readFile(path.join(tmp, 'bin', name), 'utf8')).split('\n').filter(Boolean)

  function connectionToml(extra = '', password = '') {
    return `${extra}
[[connections]]
id = "pg"
name = "PGlite"
host = "127.0.0.1"
port = ${port}
database = "postgres"
username = "postgres"
${password ? `password = "${password}"` : ''}
ssl_mode = "disable"
lazy = true
`
  }

  beforeAll(async () => {
    port = await startDemoDatabase()
  }, 120_000)

  afterAll(async () => {
    await stopDemoDatabase()
  })

  beforeEach(async () => {
    await loadConfigFromString(connectionToml())
    tmp = await mkdtemp(path.join(os.tmpdir(), 'pgconsole-dump-'))
    registry = createExportFileRegistry()
    setExportFileRegistry(registry)
    clearAuditEventsForTest()
    await fakePgDump()
  })

  afterEach(async () => {
    setExportFileRegistry(undefined)
    setBundledPgDump(undefined)
    await rm(tmp, { recursive: true, force: true })
  })

  const base = ['--format=plain', '--encoding=UTF8', '--verbose']
  it.each([
    ['a database, structure and data', { scope: 'database', content: 'structure_and_data' }, ['--no-owner', '--no-privileges']],
    ['a schema, structure only', { scope: 'schema', schema: 'app', content: 'structure' }, ['--schema-only', '--no-owner', '--no-privileges', '--schema="app"']],
    ['a table, data only, as INSERTs', { scope: 'table', schema: 'public', table: 'orders', content: 'data', inserts: true },
      ['--data-only', '--no-owner', '--no-privileges', '--inserts', '--rows-per-insert=1000', '--table="public"."orders"']],
    ['with owners and privileges, clean', { scope: 'database', content: 'structure_and_data', ownersAndPrivileges: true, clean: true }, ['--clean', '--if-exists']],
    ['everything', { scope: 'schema', schema: 'app', content: 'structure', ownersAndPrivileges: true, clean: true, inserts: true },
      ['--schema-only', '--clean', '--if-exists', '--inserts', '--rows-per-insert=1000', '--schema="app"']],
  ])('gives pg_dump the arguments for %s', async (_name, req, args) => {
    const { token, filePath } = chooseFile('dump.sql')

    await runDump({ connectionId: 'pg', fileToken: token, ...req })

    expect(await recorded('args')).toEqual([...base, `--file=${filePath}.part`, ...args])
  })

  it('quotes schema and table names so pg_dump takes them literally', async () => {
    const table = chooseFile('table.sql')
    await runDump({ connectionId: 'pg', fileToken: table.token, scope: 'table', schema: 'My"Sch*ema?', table: 't.a"B', content: 'structure' })
    expect((await recorded('args')).at(-1)).toBe('--table="My""Sch*ema?"."t.a""B"')

    const schema = chooseFile('schema.sql')
    await runDump({ connectionId: 'pg', fileToken: schema.token, scope: 'schema', schema: 'a.b*', content: 'structure' })
    expect((await recorded('args')).at(-1)).toBe('--schema="a.b*"')
  })

  it('passes the connection in the environment, and the password nowhere else', async () => {
    await loadConfigFromString(connectionToml('', 'pw-Secret-42'))
    const inherited = { PGSERVICE: process.env.PGSERVICE, PGPASSFILE: process.env.PGPASSFILE, LC_ALL: process.env.LC_ALL }
    Object.assign(process.env, { PGSERVICE: 'elsewhere', PGPASSFILE: '/elsewhere/.pgpass', LC_ALL: 'fr_FR.UTF-8' })
    try {
      const { token } = chooseFile('env.sql')
      await runDump({ connectionId: 'pg', fileToken: token, ...database })
    } finally {
      for (const [key, value] of Object.entries(inherited)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }

    const env = await recorded('env')
    expect(env).toEqual(expect.arrayContaining([
      'PGHOST=127.0.0.1', `PGPORT=${port}`, 'PGUSER=postgres', 'PGDATABASE=postgres', 'PGPASSWORD=pw-Secret-42',
      'PGSSLMODE=disable', 'PGCONNECT_TIMEOUT=10', 'LC_MESSAGES=C',
    ]))
    expect(env.filter((line) => line.startsWith('PGSERVICE=') || line.startsWith('PGPASSFILE=') || line.startsWith('LC_ALL='))).toEqual([])
    expect((await recorded('args')).join('\n')).not.toContain('pw-Secret-42')
  })

  it('streams what is being dumped, then the file name and size, and leaves only the file', async () => {
    await fakePgDump('slow')
    const { token, filePath } = chooseFile('done.sql')

    const responses = await runDump({ connectionId: 'pg', fileToken: token, ...database })

    expect(responses).toEqual([{ current: 'public.orders' }, { done: true, fileName: 'done.sql', size: 10n }])
    expect(await readdir(tmp)).toEqual(['bin', 'done.sql'])
    expect(await readFile(filePath, 'utf8')).toBe('-- a dump\n')
  })

  it('uses the pg_dump set in Settings when it fits, over a newer one', async () => {
    const settingsPgDump = path.join(tmp, 'bin', 'pg_dump-settings')
    await writeFile(settingsPgDump, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "pg_dump (PostgreSQL) 98.0"; exit 0; fi
for arg in "$@"; do case "$arg" in --file=*) out="\${arg#--file=}";; esac; done
printf -- '-- from the pg_dump in Settings\\n' > "$out"
`)
    await chmod(settingsPgDump, 0o755)
    const dataDir = path.join(tmp, 'data')
    await run('mkdir', ['-p', dataDir])
    resetSettingsStoreForTest()
    await initSettingsStore(dataDir)
    try {
      await setPgDumpPath(settingsPgDump)
      await loadConfigFromString(connectionToml())  // the connection, after the store made settings live
      const { token, filePath } = chooseFile('settings.sql')

      await runDump({ connectionId: 'pg', fileToken: token, ...database })

      expect(await readFile(filePath, 'utf8')).toBe('-- from the pg_dump in Settings\n')
    } finally {
      resetSettingsStoreForTest()
    }
  })

  it("fails with pg_dump's own message, leaves no part file, and keeps a file already there", async () => {
    await fakePgDump('fail')
    const { token, filePath } = chooseFile('failed.sql')
    await writeFile(filePath, 'the old dump')

    const err = await failure(runDump({ connectionId: 'pg', fileToken: token, ...database }))

    expect(err.code).toBe(Code.Unknown)
    expect(err.rawMessage).toBe('pg_dump: error: query failed: ERROR:  permission denied for table orders\npg_dump: detail: Query was: LOCK TABLE public.orders IN ACCESS SHARE MODE')
    expect(await readdir(tmp)).toEqual(['bin', 'failed.sql'])
    expect(await readFile(filePath, 'utf8')).toBe('the old dump')
  })

  it('cancels: pg_dump is stopped, and there is no part file', async () => {
    await fakePgDump('hang')
    const { token, filePath } = chooseFile('cancelled.sql')
    await writeFile(filePath, 'the old dump')
    const controller = new AbortController()
    let sawPart = false

    const err = await failure(runDump({ connectionId: 'pg', fileToken: token, ...database }, {
      signal: controller.signal,
      onResponse: () => {
        sawPart = existsSync(`${filePath}.part`)
        controller.abort()
      },
    }))

    expect(err.code).toBe(Code.Canceled)
    expect(sawPart).toBe(true)
    const pid = Number(await readFile(path.join(tmp, 'bin', 'pid'), 'utf8'))
    expect(() => process.kill(pid, 0)).toThrow()
    expect(await readdir(tmp)).toEqual(['bin', 'cancelled.sql'])
    expect(await readFile(filePath, 'utf8')).toBe('the old dump')
  }, 30_000)

  describe('the chosen file', () => {
    it('refuses an unknown token, and runs nothing', async () => {
      const err = await failure(runDump({ connectionId: 'pg', fileToken: 'made-up', ...database }))

      expect(err.code).toBe(Code.NotFound)
      expect(err.rawMessage).toBe('The file chosen for this dump is no longer available; dump again and choose the file')
      expect(existsSync(path.join(tmp, 'bin', 'args'))).toBe(false)
    })

    it('refuses a token that was used', async () => {
      const { token } = chooseFile('once.sql')
      await runDump({ connectionId: 'pg', fileToken: token, ...database })

      expect((await failure(runDump({ connectionId: 'pg', fileToken: token, ...database }))).code).toBe(Code.NotFound)
    })

    it('is refused outside the desktop app', async () => {
      const { token } = chooseFile('web.sql')
      setExportFileRegistry(undefined)

      const err = await failure(runDump({ connectionId: 'pg', fileToken: token, ...database }))

      expect(err.code).toBe(Code.FailedPrecondition)
      expect(err.rawMessage).toBe('Dumping to a file is only available in the desktop app')
    })

    it.each([
      ['an unknown scope', { scope: 'cluster', content: 'structure' }],
      ['a schema without its name', { scope: 'schema', content: 'structure' }],
      ['a table without its schema', { scope: 'table', table: 'orders', content: 'structure' }],
      ['an unknown content', { scope: 'database', content: 'everything' }],
      ['Clean with Data Only', { scope: 'database', content: 'data', clean: true }],
    ])('refuses %s, and keeps the token', async (_name, req) => {
      const { token, filePath } = chooseFile('bad.sql')

      const err = await failure(runDump({ connectionId: 'pg', fileToken: token, ...req }))

      expect(err.code).toBe(Code.InvalidArgument)
      expect(registry.take(token)).toBe(filePath)
    })
  })

  describe('permissions', () => {
    const asAlice = (permissions: string) => loadConfigFromString(connectionToml(`
[auth]
jwt_secret = "test-secret-key-at-least-32-characters-long"

[[users]]
email = "alice@example.com"
password = "pw"

[[iam]]
connection = "pg"
permissions = [${permissions}]
members = ["user:alice@example.com"]
`))

    it.each([['"read"', "'export'"], ['"export"', "'read'"]])('refuses a user with only %s, and keeps the token', async (permissions, missing) => {
      await asAlice(permissions)
      const { token, filePath } = chooseFile('denied.sql')

      const err = await failure(runDump({ connectionId: 'pg', fileToken: token, ...database }, { user: { email: 'alice@example.com', name: 'Alice' } }))

      expect(err.code).toBe(Code.PermissionDenied)
      expect(err.rawMessage).toContain(missing)
      expect(registry.take(token)).toBe(filePath)
    })

    it('dumps for a user with read and export', async () => {
      await asAlice('"read", "export"')
      const { token } = chooseFile('allowed.sql')

      const responses = await runDump({ connectionId: 'pg', fileToken: token, ...database }, { user: { email: 'alice@example.com', name: 'Alice' } })

      expect(responses.at(-1)).toMatchObject({ done: true })
    })
  })

  it('records each completed, failed and cancelled dump', async () => {
    const done = chooseFile('done.sql')
    await runDump({ connectionId: 'pg', fileToken: done.token, scope: 'table', schema: 'public', table: 'orders', content: 'structure_and_data' })
    await fakePgDump('fail')
    const failed = chooseFile('failed.sql')
    await failure(runDump({ connectionId: 'pg', fileToken: failed.token, scope: 'schema', schema: 'app', content: 'structure' }))
    await fakePgDump('hang')
    const cancelled = chooseFile('cancelled.sql')
    const controller = new AbortController()
    await failure(runDump({ connectionId: 'pg', fileToken: cancelled.token, scope: 'database', content: 'data' }, {
      signal: controller.signal, onResponse: () => controller.abort(),
    }))

    const events = listAuditEvents('pg', 10).reverse()
    expect(events).toEqual([
      expect.objectContaining({ action: 'data.dump', actor: 'guest', database: 'postgres', scope: 'table', object: 'public.orders', content: 'structure_and_data', file: 'done.sql', size: 10, outcome: 'completed', success: true }),
      expect.objectContaining({ action: 'data.dump', scope: 'schema', object: 'app', content: 'structure', file: 'failed.sql', size: 0, outcome: 'failed', success: false, error: expect.stringContaining('permission denied') }),
      expect.objectContaining({ action: 'data.dump', scope: 'database', object: 'postgres', content: 'data', file: 'cancelled.sql', size: 0, outcome: 'cancelled', success: false }),
    ])

    const entries = await queryServiceHandlers.getAuditLogEntries!({ connectionId: 'pg', limit: 10 } as never, context(new AbortController().signal))
    expect(entries.entries?.map((entry) => entry.sql)).toContain('dump table public.orders (structure_and_data) to done.sql')
  }, 30_000)

  it("says which version is needed when there's no pg_dump for the server", async () => {
    const err = await dumpToFile({
      details: { host: '127.0.0.1', port, database: 'postgres', username: 'postgres', password: undefined, sslMode: 'disable' },
      appUser: 'guest', filePath: path.join(tmp, 'none.sql'), scope: { kind: 'database' }, content: 'structure',
      ownersAndPrivileges: false, clean: false, inserts: false, signal: new AbortController().signal, onProgress: () => {},
      pgDump: { roots: [], env: { PATH: '' }, platform: 'linux' },
    }).catch((e: unknown) => e as Error)

    expect(err).toBeInstanceOf(PgDumpNotFoundError)
    expect((err as Error).message).toMatch(/^Dumping PostgreSQL \d+ needs pg_dump \d+ or newer\./)
    expect(await readdir(tmp)).toEqual(['bin'])
  })
})

// ---- The installed pg_dump on scratch clusters (PGCONSOLE_PG_DUMP_TEST=1)

const majors = installedMajors()

describe.skipIf(!process.env.PGCONSOLE_PG_DUMP_TEST || majors.length === 0)('dumps with the installed pg_dump, run back into an empty database', () => {
  const newest = majors[majors.length - 1]
  let cluster: ScratchCluster
  let admin: postgres.Sql
  let databases = 0

  const SEED = `
    CREATE SCHEMA app;
    CREATE TYPE app.status AS ENUM ('new', 'paid', 'shipped');
    CREATE TABLE app.customers (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL, tags text[], profile jsonb);
    CREATE SEQUENCE app.order_no START 1000;
    CREATE TABLE app.orders (
      id bigserial PRIMARY KEY, customer_id int NOT NULL REFERENCES app.customers, no int DEFAULT nextval('app.order_no'),
      status app.status NOT NULL DEFAULT 'new', total numeric(12,2), photo bytea, note text, updated_at timestamptz);
    CREATE FUNCTION app.touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at := '2026-01-01'; RETURN NEW; END $$;
    CREATE TRIGGER orders_touch BEFORE UPDATE ON app.orders FOR EACH ROW EXECUTE FUNCTION app.touch();
    CREATE FUNCTION app.order_total(c int) RETURNS numeric LANGUAGE sql STABLE BEGIN ATOMIC SELECT sum(total) FROM app.orders WHERE customer_id = c; END;
    CREATE VIEW app.big_orders AS SELECT * FROM app.orders WHERE total > 100;
    INSERT INTO app.customers (name, tags, profile)
      SELECT 'c' || g, ARRAY['a', 'b''q', E'tab\\there', NULL], jsonb_build_object('n', g, 'q', 'x"y') FROM generate_series(1, 50) g;
    INSERT INTO app.orders (customer_id, status, total, photo, note)
      SELECT 1 + g % 50, (ARRAY['new', 'paid', 'shipped'])[1 + g % 3]::app.status, g * 1.5, decode(lpad(to_hex(g % 256), 2, '0') || '00ff', 'hex'),
        CASE WHEN g % 7 = 0 THEN NULL ELSE E'line\\nbreak\\\\ ' || g END
      FROM generate_series(1, 2500) g;
    GRANT SELECT ON app.orders TO PUBLIC;
    CREATE SCHEMA other;
    CREATE TABLE other.things (id int PRIMARY KEY, label text);
    INSERT INTO other.things VALUES (1, 'one'), (2, NULL);
    CREATE TABLE public."Weird*.?""x" (id int GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, "Label" text);
    INSERT INTO public."Weird*.?""x" ("Label") SELECT 'w' || g FROM generate_series(1, 1500) g;
  `
  const WEIRD = 'public."Weird*.?""x"'
  const SCOPES: Record<string, { scope: DumpScope; pattern: string[]; tables: string[] }> = {
    database: { scope: { kind: 'database' }, pattern: [], tables: ['app.customers', 'app.orders', 'other.things', WEIRD] },
    schema: { scope: { kind: 'schema', schema: 'app' }, pattern: ['--schema="app"'], tables: ['app.customers', 'app.orders'] },
    table: { scope: { kind: 'table', schema: 'public', table: 'Weird*.?"x' }, pattern: ['--table="public"."Weird*.?""x"'], tables: [WEIRD] },
  }

  const connect = (db: string, user = 'app_owner') =>
    postgres({ host: cluster.host, port: cluster.port, user, database: db, max: 1, onnotice: () => {} })

  async function freshDatabase(): Promise<string> {
    const name = `target_${++databases}`
    await admin.unsafe(`CREATE DATABASE ${name} OWNER app_owner`)
    return name
  }

  // As a user would run the file: Run SQL File's runner, in one transaction, as the database's owner.
  async function restore(file: string, db: string, on: ScratchCluster = cluster) {
    const result = await runSqlFile({
      details: { host: on.host, port: on.port, database: db, username: 'app_owner', password: undefined, sslMode: 'disable' },
      appUser: 'restore', filePath: file, mode: 'transaction', continueOnError: false, searchPath: '', signal: new AbortController().signal,
      progress: { statements: 0, failed: 0, bytesRead: 0, line: 0 }, onProgress: () => {}, checkPermissions: () => {},
    })
    expect(result.errors).toEqual([])
    expect(result.outcome).toBe('completed')
  }

  // The objects, as pg_dump --schema-only writes them, without the random \restrict keys.
  async function objects(db: string, pattern: string[], extra: string[] = ['--no-owner', '--no-privileges']) {
    const { stdout } = await run(path.join(cluster.binDir, 'pg_dump'), ['--schema-only', ...extra, ...pattern, '-h', cluster.host, '-p', String(cluster.port), '-U', 'app_owner', db])
    return stdout.split('\n').filter((line) => !line.startsWith('\\restrict') && !line.startsWith('\\unrestrict')).join('\n')
  }

  async function rows(db: string, tables: string[]) {
    const sql = connect(db)
    try {
      const result: Record<string, unknown> = {}
      for (const table of tables) {
        const [row] = await sql.unsafe(`SELECT count(*)::int AS n, md5(coalesce(string_agg(t::text, E'\\n' ORDER BY t::text), '')) AS h FROM ${table} t`)
        result[table] = row
      }
      const sequences = await sql`SELECT schemaname || '.' || sequencename AS name, last_value FROM pg_sequences ORDER BY 1`
      result.sequences = sequences.filter((seq) => tables.some((table) => table.split('.')[0] === seq.name.split('.')[0]))
      return result
    } finally {
      await sql.end()
    }
  }

  async function dump(
    scope: DumpScope,
    content: DumpContent,
    options: { ownersAndPrivileges?: boolean; clean?: boolean; inserts?: boolean } = {},
    onResponse?: (res: PartialMessage<DumpToFileResponse>) => void,
  ): Promise<string> {
    const { token, filePath } = chooseFile(`dump_${randomBytes(4).toString('hex')}.sql`)
    await runDump({
      connectionId: 'src', fileToken: token, content,
      scope: scope.kind, schema: scope.kind === 'database' ? '' : scope.schema, table: scope.kind === 'table' ? scope.table : '',
      ...options,
    }, { onResponse })
    return filePath
  }

  beforeAll(async () => {
    cluster = await startCluster(newest)
    admin = postgres({ host: cluster.host, port: cluster.port, user: 'postgres', database: 'postgres', max: 1, onnotice: () => {} })
    await admin.unsafe('CREATE ROLE app_owner LOGIN')
    await admin.unsafe('CREATE DATABASE src OWNER app_owner')
    const src = connect('src')
    await src.unsafe(SEED)
    await src.end()
  }, 120_000)

  afterAll(async () => {
    await admin?.end()
    await cluster?.stop()
  })

  beforeEach(async () => {
    await loadConfigFromString(`
[[connections]]
id = "src"
name = "Scratch"
host = "${cluster.host}"
port = ${cluster.port}
database = "src"
username = "app_owner"
ssl_mode = "disable"
lazy = true
`)
    tmp = await mkdtemp(path.join(os.tmpdir(), 'pgconsole-dump-'))
    registry = createExportFileRegistry()
    setExportFileRegistry(registry)
  })

  afterEach(async () => {
    setExportFileRegistry(undefined)
    await rm(tmp, { recursive: true, force: true })
  })

  const contents: DumpContent[] = ['structure_and_data', 'structure', 'data']
  it.each(Object.keys(SCOPES).flatMap((scope) => contents.map((content) => [scope, content] as const)))(
    `%s, %s: pg_dump ${newest}'s dump gives the same objects and rows`, async (scopeName, content) => {
      const { scope, pattern, tables } = SCOPES[scopeName]
      const target = await freshDatabase()

      // A data-only dump runs into the structure of the same scope.
      if (content === 'data') await restore(await dump(scope, 'structure'), target)
      await restore(await dump(scope, content), target)

      expect(await objects(target, pattern)).toBe(await objects('src', pattern))
      const source = await rows('src', tables)
      if (content === 'structure') {
        expect(Object.values(await rows(target, tables)).slice(0, tables.length)).toEqual(tables.map(() => ({ n: 0, h: 'd41d8cd98f00b204e9800998ecf8427e' })))
      } else {
        expect(await rows(target, tables)).toEqual(source)
      }
    }, 60_000)

  it("streams the objects pg_dump works on", async () => {
    const current: string[] = []
    await dump({ kind: 'database' }, 'structure_and_data', {}, (res) => { if (res.current) current.push(res.current) })

    expect(current).toEqual(expect.arrayContaining(['app.orders']))
  })

  it('keeps owners and privileges only when asked', async () => {
    const portable = await readFile(await dump({ kind: 'database' }, 'structure'), 'utf8')
    expect(portable).not.toContain('OWNER TO')
    expect(portable).not.toContain('GRANT ')

    const file = await dump({ kind: 'database' }, 'structure', { ownersAndPrivileges: true })
    const text = await readFile(file, 'utf8')
    expect(text).toContain('ALTER TABLE app.orders OWNER TO app_owner;')
    expect(text).toContain('GRANT SELECT ON TABLE app.orders TO PUBLIC;')
    const target = await freshDatabase()
    await restore(file, target)
    expect(await objects(target, [], [])).toBe(await objects('src', [], []))
  }, 60_000)

  it('runs a Clean dump twice into the same database', async () => {
    const file = await dump({ kind: 'database' }, 'structure_and_data', { clean: true })
    expect(await readFile(file, 'utf8')).toContain('DROP TABLE IF EXISTS app.orders;')
    const target = await freshDatabase()

    await restore(file, target)
    await restore(file, target)

    expect(await rows(target, SCOPES.database.tables)).toEqual(await rows('src', SCOPES.database.tables))
  }, 60_000)

  it('writes INSERTs of up to 1,000 rows instead of COPY', async () => {
    const file = await dump(SCOPES.table.scope, 'structure_and_data', { inserts: true })
    const lines = (await readFile(file, 'utf8')).split('\n')
    expect(lines.filter((line) => line.startsWith('INSERT INTO'))).toHaveLength(2)
    expect(lines.filter((line) => line.startsWith('COPY '))).toEqual([])
    const target = await freshDatabase()

    await restore(file, target)

    expect(await rows(target, SCOPES.table.tables)).toEqual(await rows('src', SCOPES.table.tables))
  }, 60_000)

  it.each(majors)("pg_dump %i dumps its own server's database, which runs back", async (major) => {
    const own = await startCluster(major)
    const as = (user: string, db: string) => postgres({ host: own.host, port: own.port, user, database: db, max: 1, onnotice: () => {} })
    try {
      const sql = as('postgres', 'postgres')
      for (const statement of ['CREATE ROLE app_owner LOGIN', 'CREATE DATABASE src OWNER app_owner', 'CREATE DATABASE target OWNER app_owner']) {
        await sql.unsafe(statement)
      }
      await sql.end()
      const src = as('app_owner', 'src')
      await src.unsafe(SEED)
      await src.end()
      const filePath = path.join(tmp, `own_${major}.sql`)

      await dumpToFile({
        details: { host: own.host, port: own.port, database: 'src', username: 'app_owner', password: undefined, sslMode: 'disable' },
        appUser: 'guest', filePath, scope: { kind: 'database' }, content: 'structure_and_data',
        ownersAndPrivileges: false, clean: false, inserts: false, signal: new AbortController().signal, onProgress: () => {},
        pgDump: { settingsPath: `/usr/lib/postgresql/${major}/bin/pg_dump` },
      })
      expect(await readFile(filePath, 'utf8')).toContain(`-- Dumped by pg_dump version ${major}.`)
      await restore(filePath, 'target', own)

      const target = as('app_owner', 'target')
      const [row] = await target`SELECT (SELECT count(*)::int FROM app.orders) AS orders, (SELECT count(*)::int FROM public."Weird*.?""x") AS weird`
      await target.end()
      expect(row).toEqual({ orders: 2500, weird: 1500 })
    } finally {
      await own.stop()
    }
  }, 120_000)
})
