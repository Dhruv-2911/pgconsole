# Tasks: settings-store

Spec: [SPEC-settings-store.md](../../SPEC-settings-store.md) · Plan: [settings-store-plan.md](settings-store-plan.md)

Focused test command used below: `pnpm test --run <file>`. "Standard checks" means:

1. `npx tsc -b` (covers `src/` and `vite.config.ts` only).
2. A strict type check of server code and tests, which `tsc -b` does not cover:
   `npx tsc --noEmit --strict --target es2022 --module esnext --moduleResolution bundler --types node --skipLibCheck server/lib/settings/*.ts server/lib/config.ts server/index.ts tests/config-seam.test.ts tests/settings-*.test.ts`
   Including `server/index.ts` pulls in the whole server, so the output also shows 51
   type errors that predate this work in files outside this module. The bar is no
   errors in the files the task touched.
3. No lint problems in the files the task touched: `pnpm exec eslint <touched files>`.
   Plain `pnpm lint` already fails before any change (77 problems in `src/` and
   `website/`; see the plan's Baseline section).

---

## Task 1: Baseline

**Description:** Install dependencies and record what passes before any change, so later
failures can be told apart from pre-existing ones. No code changes.

**Acceptance criteria:**
- [x] `pnpm install --frozen-lockfile` and `pnpm gen` succeed
- [x] Results of `pnpm test --run`, `pnpm lint`, `npx tsc -b`, `pnpm build` and `pnpm test:api` are recorded under "Baseline" in `plan.md`, including any pre-existing failures
- [x] hurl 5.0.1 is available at `~/.local/bin/hurl` (no sudo)

**Verification:**
- [x] `plan.md` Baseline section lists each command with its pass or fail status

**Dependencies:** None

**Files likely touched:** `tasks/plan.md`

**Estimated scope:** XS

---

## Task 2: Config seam in `config.ts`

**Description:** Move the body of `loadConfigFromString` into a pure
`parseConfig(content): Config` that returns the config instead of assigning it.
`loadConfigFromString` becomes `demoMode = false; loadedConfig = parseConfig(content)`.
Also:
- Export `type Config`.
- Add `setLoadedConfig(config)`, which applies a settings-built config and sets the mode to `settings`.
- Add `getConfigMode(): 'toml' | 'settings' | 'demo'`.
- Export the SSL-mode and vendor lists as `VALID_SSL_MODES` and `VALID_VENDORS` for the store's validation.

**Acceptance criteria:**
- [x] `parseConfig` doesn't change `loadedConfig`; `loadConfigFromString` produces the same getter results as before for `tests/pgconsole.test.toml`
- [x] `getConfigMode()` returns `toml` after `loadConfigFromString`, `demo` after `loadDemoConfig`, and `settings` after `setLoadedConfig`
- [x] No other file needs changes; the existing suites pass

**Verification:**
- [x] `pnpm test --run tests/config-seam.test.ts tests/audit.test.ts tests/mcp.test.ts tests/iam.test.ts`
- [x] Standard checks
- [x] `git diff server/lib/config.ts` shows the validation body moved, not edited

**Dependencies:** Task 1

**Files likely touched:** `server/lib/config.ts`, `tests/config-seam.test.ts`

**Estimated scope:** S

---

## Task 3: Data directory and secret cipher

**Description:**
- **`data-dir.ts`:** `defaultDataDir(platform, env, homedir)` is a pure function for the
  Windows, macOS and Linux defaults in the spec. `ensureDataDir(path)` creates the
  directory with mode `0700`.
- **`secrets.ts`:** the `SecretCipher` interface, `setSecretCipher` / `getSecretCipher`,
  and the default `keyfile` cipher. It uses AES-256-GCM with a random 32-byte key in
  `<data-dir>/secret.key` (mode `0600`), a fresh IV per call, and output encoded as
  `base64(iv).base64(tag).base64(ciphertext)`.

**Acceptance criteria:**
- [x] Encrypt → decrypt round-trips; tampered ciphertext and a different key both make `decrypt` throw
- [x] The key file is created once, with mode `0600`, and reused on the next init
- [x] `defaultDataDir` returns the spec paths for `win32`, `darwin` and `linux`, including the `XDG_CONFIG_HOME` override

**Verification:**
- [x] `pnpm test --run tests/settings-secrets.test.ts`
- [x] Standard checks

**Dependencies:** Task 1 (independent of Task 2)

**Files likely touched:** `server/lib/settings/data-dir.ts`, `server/lib/settings/secrets.ts`, `tests/settings-secrets.test.ts`

**Estimated scope:** S

---

## Task 4: Store core and settings → `Config`

**Description:**
- **`store.ts`:**
  - Types `StoredSettings`, `StoredServer`, `StoredAIProvider`, `ServerView` and `AIProviderView`.
  - `initSettingsStore(dataDir)`: if the file is missing, create an empty version-1 file. Validate its shape. Move a corrupt file to `settings.json.corrupt-<ISO timestamp>` and start empty. Refuse to start on a `version` above 1. Record the cipher id.
  - Temp-file-then-rename writes (retry briefly on `EPERM`/`EBUSY`). The write queue for mutations moved to Task 7, where its first caller and its concurrency test are.
  - Read-only `listServers()` / `listAIProviders()`, returning views with `has_*` and `*_unreadable` flags.
- **`build-config.ts`:** the pure `buildSettingsConfig(settings, decrypt)` from the spec.
  `store.ts` applies its result through `setLoadedConfig` after init.

**Acceptance criteria:**
- [x] A fresh dir produces a valid empty file; re-init reads it back
- [x] A corrupt file is moved aside and the app starts empty; a `version: 2` file throws and is left byte-identical
- [x] `buildSettingsConfig`:
  - Connection IDs are `<server.id>/<db>` and names are `<server.name> / <db>`; every connection is `lazy: true`.
  - No providers → `ai` undefined; `auth` undefined.
  - An undecryptable secret → field absent and a view flag set.

**Verification:**
- [x] `pnpm test --run tests/settings-store.test.ts tests/settings-build-config.test.ts`
- [x] Standard checks

**Dependencies:** Tasks 2, 3

**Files likely touched:** `server/lib/settings/store.ts`, `server/lib/settings/build-config.ts`, `tests/settings-store.test.ts`, `tests/settings-build-config.test.ts`

**Estimated scope:** M

---

## Checkpoint A: Foundation
- [x] `pnpm test --run` passes (compared against the baseline)
- [x] Standard checks clean
- [x] TOML mode unchanged

---

## Task 5: Settings mode boots

**Description:**
- **`server/index.ts`:**
  - `parseArgs` gains `--demo` and `--data-dir`, and selects the mode per the spec table.
  - `--config` together with `--data-dir` exits 1 with a message.
  - Settings branch: `ensureDataDir` → `initSettingsStore` (which applies the config), then log the mode and data dir.
  - Settings mode calls `app.listen(port, '127.0.0.1')`.
  - `GET /api/setting` adds `mode`.
- **`docker-entrypoint.sh`:** passes `--demo` when there's no config file.
- **`package.json`:** add a `dev:settings` script (like `dev`, but with
  `--data-dir .pgconsole-data`).
- **`.gitignore`:** add `.pgconsole-data/`.

**Acceptance criteria:**
- [x] `node dist/server.mjs --data-dir <tmp>` starts in settings mode with zero servers, listens on `127.0.0.1:9876` only, and `/api/setting` returns `"mode":"settings"`
- [x] `--demo` starts the demo; `--config tests/pgconsole.test.toml` behaves as before; `--config x --data-dir y` exits 1
- [x] The entrypoint passes `--demo` when no config file exists and `--config` when one does

**Verification:**
- [x] `pnpm build`, then run each invocation above. Check `ss -ltnp | grep 9876` and `curl -s localhost:9876/api/setting`
- [x] `pnpm test:api` passes (TOML regression)
- [x] Entrypoint: run it with a stub `node` on `PATH` that prints its arguments, with and without the config file
- [x] Standard checks

**Dependencies:** Task 4

**Files likely touched:** `server/index.ts`, `docker-entrypoint.sh`, `package.json`, `.gitignore`

**Estimated scope:** M

---

## Task 6: Host-header guard and dev proxy over loopback

**Description:** `host-guard.ts` is Express middleware that returns 403 unless the
`Host` hostname is `localhost`, `127.0.0.1` or `[::1]`. It's mounted first, in settings
mode only. Then check that `pnpm dev:settings` works through the Vite proxy and
`wait-for-port`, both of which target `localhost`, while the server listens on
`127.0.0.1`. If not, point both at `127.0.0.1`.

**Acceptance criteria:**
- [x] The middleware allows the three loopback hostnames on any port, and returns 403 for `evil.example`, an empty `Host`, and `127.0.0.1.evil.example`
- [x] With the built server in settings mode, `curl -H 'Host: evil.example:9876' http://127.0.0.1:9876/api/setting` → 403
- [x] `pnpm dev:settings` serves the UI at `http://localhost:5173`, and `/api/setting` through the proxy returns 200

**Verification:**
- [x] `pnpm test --run tests/settings-host-guard.test.ts`
- [x] The manual curl checks above
- [x] Standard checks

**Dependencies:** Task 5

**Files likely touched:** `server/lib/settings/host-guard.ts`, `server/index.ts`, `tests/settings-host-guard.test.ts`, possibly `vite.config.ts` and `scripts/wait-for-port.mjs`

**Estimated scope:** S

---

## Checkpoint B: End-to-end boot
- [x] All Checkpoint B items in `plan.md`
- [x] **Human review before Phase 3** (user approved Phase 3 on 2026-12-18)

---

## Task 7: Server mutations

**Description:** Add `mutateSettings` (a single in-process write queue: copy, change,
persist, then apply) and, on top of it, `upsertServer`, `deleteServer` and
`setServerDatabases`:
- Validation per the spec: non-empty `name`, `host` and `username`; integer `port` from 1 to 65535; `ssl_mode` in `VALID_SSL_MODES`.
- Secret input semantics: `undefined` keeps, `null` clears, a string replaces.
- Every success persists, then re-applies the config.

**Acceptance criteria:**
- [x] Create → `setServerDatabases(id, ['app', 'analytics'])` → `getConnections()` returns `<id>/analytics` and `<id>/app`. A re-init from the same dir returns the same IDs.
- [x] The three password cases behave as specified; the raw `settings.json` bytes never contain the plaintext password
- [x] Port 0 and an empty host are rejected with field-named errors and leave the file byte-identical; two concurrent upserts both persist

**Verification:**
- [x] `pnpm test --run tests/settings-store.test.ts`
- [x] Standard checks

**Dependencies:** Task 5

**Files likely touched:** `server/lib/settings/store.ts`, `tests/settings-store.test.ts`

**Estimated scope:** S

---

## Task 8: AI provider mutations

**Description:** Add `upsertAIProvider` and `deleteAIProvider`:
- `vendor` must be in `VALID_VENDORS`, with at most one provider per vendor.
- `openai-compatible` requires an http(s) `base_url`; `api_key` is required for every other vendor.
- The same secret semantics as servers, and every success re-applies the config.

**Acceptance criteria:**
- [x] After a successful upsert, `getAIProviders()` returns the provider with its decrypted key; views expose only `has_api_key`
- [x] A second `openai` provider, `openai-compatible` without `base_url`, and `anthropic` without a key are each rejected with field-named errors and leave the file unchanged
- [x] Deleting the last provider makes `getAIConfig()` undefined

**Verification:**
- [x] `pnpm test --run tests/settings-store.test.ts`
- [x] Standard checks

**Dependencies:** Task 5 (independent of Task 7)

**Files likely touched:** `server/lib/settings/store.ts`, `tests/settings-store.test.ts`

**Estimated scope:** S

---

## Task 9: `importFromToml`

**Description:** `toml-import.ts` implements the spec's import rules:
- `parseConfig` validates the TOML.
- Connections are grouped by host, port, username, password and SSL settings into servers, and merged into an existing server with the same host, port and username.
- AI providers are imported, first one per vendor; an existing provider for a vendor is kept.
- Unsupported sections are reported as skipped.
- It ends in one atomic write and returns `TomlImportReport`.

**Acceptance criteria:**
- [x] Three connections on one host and user, plus one on another host, become two servers; importing again merges and creates no duplicates
- [x] Users, groups, IAM rules, login settings, agents, labels, banner, branding and timeouts appear in `skipped`; imported secrets are encrypted in the raw file
- [x] Invalid TOML returns the `parseConfig` error and leaves `settings.json` byte-identical; `tests/pgconsole.test.toml` imports cleanly

**Verification:**
- [x] `pnpm test --run tests/settings-toml-import.test.ts`
- [x] Standard checks

**Dependencies:** Tasks 7, 8

**Files likely touched:** `server/lib/settings/toml-import.ts`, `server/lib/settings/store.ts`, `tests/settings-toml-import.test.ts`

**Estimated scope:** S

---

## Checkpoint C: Complete
- [x] Each of the 14 success criteria in the spec is checked, with the command or test that proves it
- [x] `pnpm test --run`, `npx tsc -b`, `pnpm build` and `pnpm test:api` all pass; no lint problems in touched files
- [x] `CAPABILITY-MAP.md` shows `settings-store` as done
- [x] Pushed to `origin/feat/desktop-settings` on 2026-12-18 at the user's request; review follows the push
