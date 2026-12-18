# Spec: settings-store

Module of [CAPABILITY-MAP.md](CAPABILITY-MAP.md). Status: **Approved and implemented 2026-12-18** (see `tasks/done/settings-store-plan.md`, Verification Evidence).

## Objective

Let pgconsole run with **no `pgconsole.toml`**. Servers and AI providers are kept in a
local settings file that the app reads and writes itself. This module is the foundation
the settings UI modules (`server-connections`, `ai-provider-settings`) and the desktop app
(`desktop-shell`) build on. It has no UI of its own.

User-facing outcome once the consumer modules exist: a user installs the app, adds a
server in Settings, and starts querying. No file to edit, no login screen.

### Acceptance (module level)

- With no flags, the server starts in **settings mode**: config comes from
  `<data-dir>/settings.json`, auth and IAM are off, and every connection is available.
- `--config pgconsole.toml` behaves exactly as today (**TOML mode**).
- `--demo` starts the built-in demo database (**demo mode**). The Docker image keeps
  its current behavior.
- Passwords and API keys are never written to disk or logs in plaintext and never
  returned by any API.

## Scope

**In:** mode selection; data directory; `settings.json` format, validation and atomic
persistence; secret encryption interface plus a default cipher; a mutation API for
servers, discovered databases and AI providers; mapping the stored settings onto the
existing `Config` so the current getters (`getConnections()`, `getAIProviders()`, …)
keep working unchanged; settings-mode network safety (bind to loopback, reject foreign
Host headers); `mode` in `GET /api/setting`; a one-time **import of an existing
`pgconsole.toml`** into settings (store function only).

**Out (owned by other modules):** settings UI and RPCs, the "Import from pgconsole.toml"
button, and database discovery queries (`server-connections`); model listing
(`ai-provider-settings`); Electron and the `safeStorage` cipher (`desktop-shell`); MCP
agents in settings mode.

## Design

### Modes (`server/index.ts`)

| Invocation | Mode | Notes |
|---|---|---|
| `--config <path>` or `PGCONSOLE_CONFIG` env | `toml` | Unchanged |
| `--demo` | `demo` | Was the no-flag default; now explicit |
| no flags, optional `--data-dir <path>` | `settings` | New default |
| `--config` together with `--data-dir` | error | Exit 1: "choose one" |
| `--demo` together with `--config` or `--data-dir` | error | Exit 1 |

Explicit flags win over `PGCONSOLE_CONFIG`: `--data-dir` starts settings mode even when
the variable is set, and `--config` wins over the variable as before.

`docker-entrypoint.sh` passes `--demo` when no config file exists, so `docker run` with
no config still starts the demo.

### Data directory

`--data-dir <path>` if given. Otherwise:
- Windows: `%APPDATA%\pgconsole`
- macOS: `~/Library/Application Support/pgconsole`
- Linux: `${XDG_CONFIG_HOME:-~/.config}/pgconsole`

The directory is created on first start (mode `0700` on POSIX). `desktop-shell` will
always pass its own `app.getPath('userData')`.

### `settings.json` (version 1)

```json
{
  "version": 1,
  "cipher": "keyfile",
  "servers": [
    {
      "id": "6f1c2e0a-…",
      "name": "Prod cluster",
      "host": "10.0.0.5",
      "port": 5432,
      "username": "app_ro",
      "password": "<ciphertext>",
      "maintenance_database": "postgres",
      "ssl_mode": "prefer",
      "ssl_ca": null, "ssl_cert": null, "ssl_key": null,
      "color": "#2f63f0",
      "databases": ["analytics", "app"]
    }
  ],
  "ai_providers": [
    {
      "id": "0b9d…",
      "vendor": "openai-compatible",
      "name": "Local Ollama",
      "model": "llama3.1",
      "base_url": "http://localhost:11434/v1",
      "api_key": null
    }
  ]
}
```

- Field names are snake_case to match `ConnectionConfig` / `AIProviderConfig` in
  `server/lib/config.ts`.
- `id`s come from `crypto.randomUUID()` and never change, so renaming a server keeps
  connection IDs (and saved editor tabs) stable.
- `databases` is the last discovered list. It is persisted so the database list
  survives a restart and an offline server. `server-connections` refreshes it.
- `cipher` records which cipher encrypted the secrets.
- **Writes are atomic:** write `settings.json.tmp`, then rename. Writes are serialized
  through one in-process queue.
- **A corrupt or invalid file** is renamed to `settings.json.corrupt-<ISO timestamp>`,
  and the app starts with empty settings and logs a warning. The file is never
  overwritten in place.
- **An unknown higher `version`** (for example, written by a newer build) makes the
  app refuse to start, with a message. It never downgrades the file.

### Secrets (`server/lib/settings/secrets.ts`)

```ts
export interface SecretCipher {
  readonly id: string                  // stored as settings.json "cipher"
  encrypt(plaintext: string): string   // returns base64
  decrypt(ciphertext: string): string  // throws if it cannot decrypt
}
export function setSecretCipher(cipher: SecretCipher): void  // call before initSettingsStore()
```

- **Default `keyfile` cipher:** AES-256-GCM with a random 32-byte key in
  `<data-dir>/secret.key` (mode `0600`). It protects `settings.json` against casual
  reading and accidental sharing, **not** against someone who can read the data
  directory. It exists for dev and non-Electron runs. The desktop app injects a
  `safeStorage` cipher instead (DPAPI on Windows, libsecret on Linux).
- **A secret that cannot be decrypted** (wrong machine, different cipher) is treated as
  absent. The record is reported with `password_unreadable: true` /
  `api_key_unreadable: true` so the UI can ask for it again. Nothing crashes.

### Mutation API (`server/lib/settings/store.ts`)

This is the contract for `server-connections`, `ai-provider-settings` and `desktop-shell`.

```ts
initSettingsStore(dataDir: string): Promise<void>

listServers(): ServerView[]
upsertServer(input: ServerInput): Promise<ServerView>        // id absent → create
deleteServer(id: string): Promise<void>
setServerDatabases(id: string, databases: string[]): Promise<void>

listAIProviders(): AIProviderView[]
upsertAIProvider(input: AIProviderInput): Promise<AIProviderView>
deleteAIProvider(id: string): Promise<void>

importFromToml(content: string): Promise<TomlImportReport>
```

- **Secret inputs** (`password`, `api_key`): `undefined` keeps the stored value, `null`
  or an empty string clears it, any other string replaces it.
- **Views never contain secrets.** They carry `has_password` / `has_api_key` and the
  `*_unreadable` flags instead.
- **Validation is in the store,** so every caller gets the same rules, and errors name
  the field:
  - Servers: non-empty `name`, `host` and `username`; `port` is an integer from 1 to 65535; `ssl_mode` is in the set `config.ts` accepts.
  - AI providers: `vendor` is in `Vendor`; at most one provider per vendor; `base_url` is required and must be http(s) for `openai-compatible`; `api_key` is required for every other vendor. These mirror the TOML rules.
  - A rejected call leaves the file unchanged.
- **Every successful mutation** persists, then re-applies the derived `Config`. The next
  `getConnections()` call already reflects the change.

### Import from `pgconsole.toml` (`server/lib/settings/toml-import.ts`)

`importFromToml(content)` takes the text of an existing TOML file and merges it into
settings. It never switches the app into TOML mode.

- **Parsing:** the TOML is parsed and validated with the same rules as `--config`.
  This needs one small refactor in `config.ts`: extract a pure
  `parseConfig(content): Config` from `loadConfigFromString`, which then calls it.
  Invalid TOML is rejected with the existing error messages, and settings are unchanged.
- **Connections become servers.** TOML `[[connections]]` that share host, port,
  username, password and SSL settings become **one server**. Their `database` values
  become that server's `databases`.
  - Server name: the connection's `name` if the group has one connection, otherwise
    `<username>@<host>:<port>`. Color comes from the first connection in the group.
  - If a server with the same host, port and username already exists in settings,
    the databases are merged into it. No duplicate server is created.
- **AI providers:** imported. The one-per-vendor rule applies: the first provider per
  vendor wins, and the rest are reported as skipped. If settings already has a
  provider for that vendor, the existing one is kept.
- **Not imported** (settings mode doesn't use these): users, groups, IAM rules, auth
  providers, agents, labels, banner, branding, and the per-connection `lock_timeout` /
  `statement_timeout`. Each skipped section is listed in the report.
- **All-or-nothing:** one atomic write. If any step fails, nothing changes.
- **Report:** `{ servers_created, servers_merged, databases_added, ai_providers_imported, skipped: [{ section, reason }] }`.
  The UI in `server-connections` shows it.

### Settings → Config (`server/lib/settings/build-config.ts`)

`buildSettingsConfig(settings, decrypt)` is a pure function that returns a `Config`:
- **Connections:** one per server per database, with `id: "<server.id>/<database>"`,
  `name: "<server.name> / <database>"`, the server's host, port, credentials and SSL
  settings, and `lazy: true`. Because every connection is lazy, the startup connection
  test never calls `process.exit(1)` for an unreachable server.
- **`ai.providers`:** the stored providers with decrypted keys. `ai` is undefined when
  there are none.
- **`auth: undefined`:** `isAuthEnabled()` returns false, so `iam.ts` already grants
  every permission. No IAM code changes.
- **Everything else:** `DEFAULT_CONFIG`.

`config.ts` gains only `export type Config`, `setLoadedConfig(config)` and
`getConfigMode()`. All other code keeps calling the existing getters.

### Network safety in settings mode

Settings mode has no login, so:
- The server listens on **`127.0.0.1` only**, never all interfaces.
- Requests whose `Host` header hostname is not `localhost`, `127.0.0.1` or `[::1]`
  get **403**. Any port is allowed, because the Vite dev proxy forwards
  `Host: localhost:5173`. This guards against DNS rebinding, where a web page tricks
  the browser into calling the local API: the attacker's domain shows up in `Host`.
- `desktop-shell` will lock this down further, so the UI can't be reached from a
  browser at all.

## Tech Stack

Node 22 built-ins only (`node:fs/promises`, `node:crypto`, `node:path`, `node:os`), plus
Express 5 middleware for the Host check. **No new dependencies.**

## Commands

```bash
pnpm install
pnpm gen
pnpm test --run tests/settings-store.test.ts tests/settings-build-config.test.ts tests/settings-toml-import.test.ts
pnpm test --run                     # full vitest suite
pnpm lint
npx tsc -b
pnpm build
pnpm test:api                       # TOML mode regression (needs hurl)
pnpm dev:settings                   # new: dev with --data-dir .pgconsole-data
node dist/server.mjs --data-dir "$(mktemp -d)"   # settings-mode smoke test
```

## Project Structure

```
server/lib/settings/
  data-dir.ts          default data dir per platform
  secrets.ts           SecretCipher, keyfile cipher, setSecretCipher()
  store.ts             load / validate / persist settings.json, mutation API
  build-config.ts      settings → Config (pure)
  toml-import.ts       importFromToml(): TOML → servers / AI providers + report
  host-guard.ts        Express middleware: loopback Host check
server/lib/config.ts   + export type Config, parseConfig() (extracted), setLoadedConfig(), getConfigMode()
server/index.ts        mode selection, --demo, --data-dir, loopback bind, mode in GET /api/setting
docker-entrypoint.sh   pass --demo when no config file
package.json           + dev:settings script
.gitignore             + .pgconsole-data/
tests/settings-store.test.ts
tests/settings-build-config.test.ts
tests/settings-toml-import.test.ts
```

New code goes in new files. Edits to upstream files stay small, so pulling from
pgplex/pgconsole stays practical.

## Code Style

Follow `server/lib/config.ts`: TypeScript, no semicolons, single quotes, plain
validation that throws `Error` with the field name, no validation library.

```ts
export function buildSettingsConfig(settings: StoredSettings, decrypt: Decrypt): Config {
  const connections: ConnectionConfig[] = settings.servers.flatMap((server) =>
    server.databases.map((database) => ({
      id: `${server.id}/${database}`,
      name: `${server.name} / ${database}`,
      host: server.host,
      port: server.port,
      database,
      username: server.username,
      password: decrypt(server.password),
      ssl_mode: server.ssl_mode,
      color: server.color,
      lazy: true,
    }))
  )
  const providers = settings.ai_providers.map((p) => ({ ...p, api_key: decrypt(p.api_key) }))
  return { ...DEFAULT_CONFIG, connections, ai: providers.length ? { providers } : undefined }
}
```

## Testing Strategy

- **Framework:** vitest. Tests go in `tests/`, following `tests/iam.test.ts`. Each test
  uses a fresh `fs.mkdtemp(os.tmpdir())` data dir, so tests never touch a real one.
- **Unit tests (`build-config`):** connection IDs and names; `lazy: true`; no
  providers → `ai` undefined; an undecryptable secret → field absent.
- **Store tests:**
  - Round-trip across re-init.
  - The three secret input cases.
  - No plaintext secret in the raw file bytes.
  - Validation rejections leave the file byte-identical.
  - A corrupt file is moved aside; a `version: 2` file is refused.
  - Concurrent upserts both persist.
- **TOML import tests:**
  - Grouping: three connections on one host and user, plus one on another host, become
    two servers.
  - Merging into an existing server.
  - One provider per vendor.
  - Skipped sections are reported.
  - Invalid TOML leaves the file byte-identical.
  - Imported passwords and keys are encrypted in the raw file.
  - `tests/pgconsole.test.toml` imports cleanly.
- **Regression:** after the `parseConfig()` extraction, `loadConfigFromString` behaves
  the same (existing suites pass).
- **Integration:** after `setLoadedConfig(buildSettingsConfig(...))`,
  `getUserPermissions('anyone', id)` returns all permissions and `isAuthEnabled()` is
  false.
- **Regression:** the existing vitest suites and `pnpm test:api` (TOML mode) pass
  unchanged.
- **Manual smoke:**
  - Settings mode logs its mode and data dir, and listens on `127.0.0.1`.
  - `curl -H 'Host: evil.example:9876' http://127.0.0.1:9876/api/setting` → 403.
  - `/api/setting` returns `"mode": "settings"`.

## Boundaries

- **Always:**
  - Route all settings reads and writes through `store.ts`.
  - Validate in the store.
  - Keep upstream-file edits minimal.
  - Run the targeted tests, lint and `tsc -b` before calling a task done.
- **Ask first:**
  - Adding any dependency.
  - Changing TOML-mode or demo-mode behavior beyond the `--demo` flag.
  - Changing the `settings.json` format once a release has shipped (it needs a migration).
  - Touching CI workflows.
- **Never:**
  - Write a secret in plaintext to disk or logs, or return one from an API.
  - Bind settings mode to a non-loopback address.
  - Overwrite a corrupt or newer-version settings file.
  - Delete the auth or IAM code (TOML mode still uses it).

## Success Criteria

1. `node dist/server.mjs` with no flags starts in settings mode, creates the default
   data dir, and logs the mode and path.
2. `--config` mode is unchanged: all existing vitest suites and `pnpm test:api` pass.
3. `--demo` starts the demo. `docker-entrypoint.sh` with no config passes `--demo`.
4. `--config x --data-dir y` exits 1 with a clear message.
5. After `upsertServer` and `setServerDatabases(id, ['app', 'analytics'])`,
   `getConnections()` returns `<id>/analytics` and `<id>/app`, both lazy. After a
   restart from the same data dir, it returns the same IDs.
6. `settings.json` never contains a stored password or API key in plaintext
   (checked on the raw bytes).
7. Secret inputs behave as specified: `undefined` keeps, `null` clears, a string
   replaces.
8. A corrupt file is moved aside and the app starts empty. A `version: 2` file stops
   startup with a message. Neither original is modified.
9. An undecryptable secret yields `*_unreadable: true` and no crash.
10. Invalid input (port 0, empty host, a second `openai` provider, `openai-compatible`
    without `base_url`) is rejected with field-named errors and leaves the file
    unchanged.
11. In settings mode the server listens only on `127.0.0.1`, and a foreign `Host`
    header gets 403. `pnpm dev:settings` still works through the Vite proxy.
12. `GET /api/setting` includes `mode`.
13. `importFromToml` turns a TOML file with connections on one host and user into one
    server with those databases. It imports AI providers (one per vendor), reports every
    skipped section, encrypts secrets, and on invalid input changes nothing.
14. `npx tsc -b` and `pnpm build` pass, and the files this module touches have no lint
    problems. (`pnpm lint` already fails before any change: 77 problems in `src/` and
    `website/`.)

## Decisions

- **App name:** `pgconsole` (data folder `%APPDATA%\pgconsole`). Decided 2026-12-18.
- **TOML import:** in scope for this module. Decided 2026-12-18.

## Open Questions

None.
