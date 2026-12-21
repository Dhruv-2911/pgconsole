# Tasks: connection-transfer

Plan: [connection-transfer-plan.md](connection-transfer-plan.md). Spec: [SPEC-connection-transfer.md](../../SPEC-connection-transfer.md).
Status: **Approved 2026-12-21.**

---

## Task 1: The file format and passphrase encryption

**Description:** `server/lib/settings/transfer.ts`, no I/O:
- `writeServersFile(entries, { passwords?, passphrase? })` → the file text (spec "The
  file"): format `pgconsole-servers`, version 1, `exported_at`, the entries with `ref`s,
  and `passwords` only when given, encrypted with scrypt (N 2^17, r 8, p 1, 16-byte salt)
  and AES-256-GCM (12-byte IV), the `servers` array as additional authenticated data.
- `readServersFile(content, passphrase?)` → the entries, whether the file has passwords,
  and the passwords when the passphrase is given. It refuses, with a clear message:
  not JSON; another format or version (a `pgconsole.toml` gets a pointer to its import);
  more than 1 MB or 1,000 servers; scrypt parameters needing more than 256 MiB (128·N·r)
  or with p above 2; a malformed
  entry; a wrong passphrase or any changed server, IV, tag or ciphertext ("The passphrase
  is wrong, or the file was changed").

**Acceptance criteria:**
- [x] Tests written first fail, then pass (21 tests; red: module missing)
- [x] Round trip with and without passwords; entries (SSL paths, databases, color) come back as written
- [x] A file without passwords has no `passwords` key
- [x] Every refusal above has a test, and the limits are checked before any key derivation (each limit read refused in under 100 ms)

**Found while writing the tests:** the spec's first limits (N 2^20, r 16, p 4) allowed 2 GiB of scrypt memory, against its own aim; now at most 256 MiB and p ≤ 2. Node needs `maxmem` raised for N 2^17 (its default is 32 MiB).

**Verification:** `pnpm vitest run tests/settings-transfer.test.ts`

**Dependencies:** None

**Files:** `server/lib/settings/transfer.ts`, `tests/settings-transfer.test.ts`

**Scope:** S

---

## Task 2: `ExportServers` and `ImportServers` RPCs

**Description:**
- **`proto/settings.proto`:** `ExportServers(server_ids, optional passphrase)` →
  `content`, `filename`, `passwords_left_out` (server names);
  `ImportServers(content, optional passphrase, dry_run)` → per server `name`, `host`,
  `username`, `already_saved`; `has_passwords`; and the counts `servers_added`,
  `servers_skipped`, `passwords_imported`. Then `pnpm gen`.
- **`store.ts`:** `exportServerEntries(ids)` (entries plus decrypted passwords, unreadable
  ones listed) and `addImportedServers(entries, passwords)` (one write; each new server
  through `buildServer`; saved ones skipped).
- **`settings-service.ts`:** the two handlers, with settings mode required and errors
  mapped as the other RPCs do.

**Acceptance criteria:**
- [x] Tests written first fail, then pass (8 new tests plus the settings-mode refusal list; red: 9 failed, 41 passed; green: 50 passed)
- [x] Export of chosen servers; without a passphrase the file holds no password and no ciphertext from `settings.json` (criterion 1)
- [x] With a passphrase, the file imports into a second data folder with a different key, and the password decrypts there (criterion 2)
- [x] A wrong passphrase, a changed server, or an invalid entry imports nothing (criterion 3); an invalid entry is named, e.g. `Server 2 (bad): port must be …`
- [x] A dry run saves nothing; a saved server is unchanged by an import, and new ones arrive with their databases (criterion 4)
- [x] An unreadable stored password is left out and named
- [x] `npx tsc -b`, eslint and the strict check clean

**Verification:** `pnpm vitest run tests/settings-service.test.ts tests/settings-transfer.test.ts`; `pnpm gen`; `npx tsc -b`

**Dependencies:** Task 1

**Files:** `proto/settings.proto`, `server/lib/settings/store.ts`, `server/services/settings-service.ts`, `tests/settings-service.test.ts`

**Scope:** M

---

## Checkpoint A: Backend
- [x] All Checkpoint A items in `plan.md`

---

## Task 3: Smoke-test round trip (red)

**Description:** a check in `tests/desktop-smoke/smoke.mjs`, written against the spec's
labels (**Export**, **Include passwords**, **Import**, the passphrase fields): export the
smoke server with its password and a passphrase through the dialog (the save dialog
replaced by a fixed path via `will-download`), check the file holds no plain password,
delete the server, import the file with the passphrase, read the new `connectionId`, and
run the query on it.

**Acceptance criteria:**
- [x] On today's packaged app the check fails (no Export button), and only that check (18 of 19 passed; the new check timed out on its first click, **Export**; local runs use `--pg-port 55432 --pg-database app_one` against the `pgc-test` container)

**Verification:** `pnpm desktop:pack`; the smoke test under `xvfb-run`

**Dependencies:** Task 2

**Files:** `tests/desktop-smoke/smoke.mjs`

**Scope:** S

---

## Task 4: Export and Import dialogs; CI dry run

**Description:**
- **`src/hooks/useSettings.ts`:** `useExportServers`, `useImportServers` (refreshes the
  server list and connections after an import).
- **`ExportServersDialog.tsx`:** the servers with checkboxes (all ticked); **Include
  passwords** off by default; when on, passphrase and confirmation (at least 8 characters,
  equal) and the note that a lost passphrase can't be recovered; **Export** downloads
  `pgconsole-servers-<date>.json` and names any server whose password was left out.
- **`ImportServersDialog.tsx`:** choose a file → dry run → the servers listed, saved ones
  marked → the passphrase field when the file has passwords, with **Import without
  passwords** → the summary.
- **`ServersSection.tsx`:** **Export** (with servers) and **Import**; **`EmptyState.tsx`:**
  **Import servers**.

**Acceptance criteria:**
- [x] Task 3's smoke check passes here on `release/linux-unpacked`, with all other checks (19 of 19)
- [x] In the packaged app, Export shows Electron's save dialog (no stub) and the saved file is the export (unstubbed, Electron's own dialog opens pre-filled with `pgconsole-servers-<date>.json` in Downloads, so `desktop/` needs no `will-download` handler; the smoke check reads the saved file as the export. Clicking Save in the native dialog isn't automated here. With the desktop's D-Bus reachable, the dialog goes through the GNOME portal on the real screen, not Xvfb)
- [x] Both dialogs work end to end in the packaged app; screenshots look right (smoke `5-export`, `6-import`; a probe for the empty state, the preview with a saved server, import without passwords)
- [x] Wrong passphrase, mismatched confirmation and a non-pgconsole file each show a clear message (also a passphrase under 8 characters; screenshots from the probe)
- [x] The CI dry run is green on Linux and Windows with the new check (run 50788794699: smoke 19/19 on both)

**Verification:** `pnpm desktop:pack`; the smoke test and a Playwright probe under `xvfb-run` with screenshots; `npx tsc -b`; lint; the Actions run

**Dependencies:** Task 3

**Files:** `src/hooks/useSettings.ts`, `src/components/settings/ExportServersDialog.tsx`, `src/components/settings/ImportServersDialog.tsx`, `src/components/settings/ServersSection.tsx`, `src/components/settings/EmptyState.tsx`

**Scope:** M

---

## Checkpoint B: Complete
- [ ] All Checkpoint B items in `plan.md`
