# Spec: connection-transfer

Module of [CAPABILITY-MAP.md](CAPABILITY-MAP.md). Depends on `server-connections`
(implemented). Status: **Approved 2026-12-21.**

## Objective

Move saved servers to another computer, or keep a backup, the way Navicat's Export and
Import Connections do. Saved passwords are encrypted with a key that only this computer
and user can read (map decision 3), so they can't travel as they are. The export can
include them, encrypted with a passphrase the user picks; without it, the file holds the
servers only.

### User stories

1. In Settings → Servers I choose **Export**, tick the servers I want (all by default) and
   save one `.json` file.
2. If I switch on **Include passwords**, I enter a passphrase twice. The passwords in the
   file are encrypted with it. The dialog says the passphrase can't be recovered.
3. On another computer (or after a reinstall) I choose **Import** and pick the file.
   pgconsole lists the servers in it and marks the ones I already have.
4. If the file has passwords, I enter the passphrase. A wrong passphrase is refused and
   nothing is imported; I can instead import the servers without their passwords.
5. Servers I already have are left as they are. The others are added, and a summary says
   what happened. Their databases appear in the picker right away.

## Scope

**In:**
- An export file format with optional passphrase-encrypted passwords.
- Two settings RPCs, export and import (the import can first read the file without
  saving anything).
- Export and Import dialogs in Settings → Servers, and Import on the empty state.
- Unit tests for the format and the RPCs; a smoke-test check of the round trip in the
  packaged app.

**Out:**
- AI providers and their API keys (decision 1).
- Importing other tools' files (Navicat `.ncx`, DBeaver, pgAdmin), and `pgpass`.
- Exporting to `pgconsole.toml` (the server version's per-database connections are a
  different model; the TOML import stays as is).
- Syncing between computers, and user docs (no desktop docs exist yet).

## Assumptions

1. **Where it runs:** the desktop app and the browser's settings mode alike. Export
   downloads a file; in the desktop app Electron shows its save dialog. Import uses a file
   picker.
2. **What a server carries:** name, host, port, username, maintenance database, SSL mode,
   color, the discovered database names, and the SSL file paths from a `pgconsole.toml`
   import, as they are. Never the stored ciphertext, the data key or `settings.json`.
3. **The same server:** same host, port and username, as the TOML import already decides.
4. **Unreadable passwords:** a password this computer can no longer decrypt is left out of
   the export, and the dialog names those servers.
5. **New ids:** imported servers get new ids, so a file can be imported into any setup.

## Design

### The file

`pgconsole-servers-<yyyy-mm-dd>.json`:

```json
{
  "format": "pgconsole-servers",
  "version": 1,
  "exported_at": "2026-12-21T10:00:00.000Z",
  "servers": [
    { "ref": "1", "name": "prod", "host": "db.example.com", "port": 5432, "username": "app",
      "maintenance_database": "postgres", "ssl_mode": "require", "color": null,
      "ssl_ca": null, "ssl_cert": null, "ssl_key": null, "databases": ["app", "reporting"] }
  ],
  "passwords": {
    "kdf": { "name": "scrypt", "N": 131072, "r": 8, "p": 1, "salt": "<base64>" },
    "cipher": "aes-256-gcm", "iv": "<base64>", "tag": "<base64>", "ciphertext": "<base64>"
  }
}
```

- `passwords` is there only when passwords were included. Its plaintext is a JSON object
  from each server's `ref` to its password.
- **Key:** scrypt from the passphrase (N 2^17, r 8, p 1: OWASP's minimum; about 128 MiB
  and a fraction of a second), with a random 16-byte salt.
- **Cipher:** AES-256-GCM with a random 12-byte IV. The additional authenticated data is
  the `servers` array in a fixed field order, so changing any server in the file (say,
  its host) makes the passwords fail to decrypt. A tampered file can't send a password to
  another host.
- **Import limits:** the file must be at most 1 MB with at most 1,000 servers; scrypt
  parameters needing more than 256 MiB (128·N·r, twice what pgconsole writes) or with p
  above 2 are refused before any key derivation, so a crafted file can't exhaust memory.
  (The first draft allowed N 2^20 with r 16, which is 2 GiB; tightened in Task 1.)
- Any other `format` or `version` is refused with a message that names it; a
  `pgconsole.toml` gets a pointer to **Import pgconsole.toml**.

### RPCs (`proto/settings.proto`)

- `ExportServers(server_ids, optional passphrase)` → the file text, its name, and the
  servers whose password was left out.
- `ImportServers(content, optional passphrase, dry_run)` → per server: new, or already
  saved; whether the file has passwords; and when not a dry run, the counts. A dry run
  reads and checks the file and saves nothing. One settings write saves the whole import.

### UI (`src/components/settings/`)

- **Servers section:** an **Export** button (when there are servers) and **Import** next
  to **Import pgconsole.toml**. The empty state gets **Import servers**.
- **Export dialog:** the servers with checkboxes; **Include passwords** (off by
  default); when on, passphrase and confirmation (at least 8 characters, equal) and the
  note that a lost passphrase can't be recovered.
- **Import dialog:** pick a file → the servers listed, those already saved marked → the
  passphrase field when the file has passwords, with **Import without passwords** as the
  other choice → a summary.

## Tech Stack

No new dependencies: Node's `crypto` (`scrypt`, AES-256-GCM), the existing ConnectRPC
settings service, React with the components in `src/components/ui/`.

## Commands

```
pnpm gen                                                   # after the .proto change
pnpm vitest run tests/settings-transfer.test.ts tests/settings-service.test.ts
pnpm test --run && pnpm build && npx tsc -b
pnpm desktop:pack && xvfb-run -a node tests/desktop-smoke/smoke.mjs --exe release/linux-unpacked/pgconsole --out <dir> …
```

## Project Structure

```
server/lib/settings/transfer.ts          the file format, passphrase crypto, export and import
server/services/settings-service.ts      ExportServers, ImportServers
proto/settings.proto                     the two RPCs and their messages
src/components/settings/ExportServersDialog.tsx, ImportServersDialog.tsx
src/components/settings/ServersSection.tsx, EmptyState.tsx   the buttons
tests/settings-transfer.test.ts          format and crypto
tests/settings-service.test.ts           the RPCs
tests/desktop-smoke/smoke.mjs            + the round trip in the packaged app
```

## Testing Strategy

- **Unit (`transfer.ts`):** round trip with and without passwords; wrong passphrase;
  a changed host, a changed ciphertext and a changed tag each refuse the passwords;
  unsupported format and version; not JSON; size, count and scrypt limits; an unreadable
  stored password left out; a file passes through new ids.
- **RPC:** export of chosen servers; dry run saves nothing; import skips saved servers,
  adds the rest with their databases, and stores passwords encrypted with this computer's
  key; a wrong passphrase saves nothing.
- **Smoke (packaged app, Linux and Windows in CI):** export the smoke server with its
  password through the dialog, delete it, import the file with the passphrase, and run a
  query on it. The save dialog is replaced by a fixed path in the test.

## Boundaries

- **Always:** keep passwords out of the file unless asked, and then only encrypted;
  refuse the whole import on any error; validate every field of an imported server as
  the add-server form does.
- **Ask first:** any new dependency; including AI providers; changing the file format
  after a release.
- **Never:** log or store the passphrase or the file's contents; put the data key,
  `settings.json` or stored ciphertext in the file; overwrite a saved server on import.

## Success Criteria

1. A file exported without passwords holds no secret: no password, no ciphertext from
   `settings.json`.
2. A file exported with passwords imports on another data folder, with that folder's key,
   and the imported server connects with its password.
3. A wrong passphrase, or any change to a server in the file, imports nothing.
4. Saved servers are never changed by an import; new ones are added with their databases.
5. The smoke test's round trip passes in the packaged app on Linux and Windows.
6. No regressions: vitest, `pnpm build`, `pnpm test:api`, `tsc -b`, the strict check and
   touched-file lint pass; the release workflow stays green.

## Decisions (2026-12-21)

1. **Servers only.** AI providers and their API keys stay out of the file.
2. **Servers already saved** (same host, port and username) are left as they are; only the
   new ones are added, as the TOML import does.
3. **Passwords are off by default**, so a plain export holds no secrets. When on, the
   passphrase is at least 8 characters, entered twice.
4. **SSL file paths** are exported as they are, so a backup restores on the same computer.
