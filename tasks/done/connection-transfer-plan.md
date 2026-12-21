# Implementation Plan: connection-transfer

Active module: `connection-transfer` ([SPEC-connection-transfer.md](../../SPEC-connection-transfer.md),
approved 2026-12-21). Index: [CAPABILITY-MAP.md](../../CAPABILITY-MAP.md). Previous module:
[release-linux-plan.md](release-linux-plan.md).
Detailed tasks: [connection-transfer-todo.md](connection-transfer-todo.md). Archive both files to `tasks/done/` when the module is done.

Status: **Approved 2026-12-21.** One commit per task on
`feat/desktop-settings`. The branch is pushed for a CI dry run in Task 4 (the release
workflow runs the smoke test on both systems); no tag or release in this module.

## Overview

1. **The file, test-first:** a module with no I/O that writes and reads the export file,
   including the passphrase encryption. Its unit tests pin the format and every refusal.
2. **The RPCs:** `ExportServers` and `ImportServers` (with a dry run), on top of the
   store. Tests prove the success criteria at the RPC level, including an import into a
   second data folder with a different key.
3. **The smoke test first:** the round trip in the packaged app, written against the
   spec's labels. It fails on today's app, which has no Export button.
4. **The dialogs:** Export and Import in Settings → Servers, and Import on the empty
   state, until the smoke check passes. Checked in the packaged app, including Electron's
   save dialog; then a CI run on Linux and Windows.

## Architecture Decisions

- **`transfer.ts` has no I/O and no store access.** It turns server entries plus
  optional passwords into file text and back, so all the format and crypto rules are
  unit-tested without a data folder. The store and the service do the rest.
- **The import validates like the add-server form.** `store.ts` gains one exported
  function that adds imported servers in a single write, through the same `buildServer`
  validation the form uses (the TOML import builds servers without it). Saved servers
  (same host, port and username) are never touched (spec decision 2).
- **Passwords never leave the backend in plain text.** Export decrypts with this
  computer's key and encrypts with the passphrase in the same call; import does the
  reverse. The passphrase lives only in the request.
- **scrypt runs async** (`crypto.scrypt`), with `maxmem` raised for N 2^17 (Node's 32 MiB
  default refuses it), so a quarter-second derivation doesn't block the backend.
- **A dry run is the same RPC.** The Import dialog's preview calls `ImportServers` with
  `dry_run`, so the preview and the import read the file with the same code.

## Task List

### Phase 1: Backend
- [ ] Task 1: `transfer.ts`: the file format and passphrase encryption, test-first
- [ ] Task 2: `ExportServers` and `ImportServers` RPCs on the store

### Checkpoint A: Backend
- [x] Unit and RPC tests pass, red first; success criteria 1–4 shown at the RPC level
- [x] vitest (834), `pnpm build`, `pnpm test:api`, `tsc -b`, the strict check (with the new files), touched-file lint; the full `pnpm lint` still fails only on upstream files this module doesn't touch (54 files in `src/` and `website/`)

### Phase 2: UI and the packaged app
- [ ] Task 3: Smoke-test round trip, red on today's app
- [ ] Task 4: Export and Import dialogs, buttons, hooks; the smoke check green here, then a CI dry run

### Checkpoint B: Complete
- [x] The smoke round trip passes in the packaged app on Linux and Windows (CI)
  - 2026-12-21, run 50788794699 (`a71d078`), green on the first try: smoke 19/19 on the installed `.deb` and the installed Windows app, the round trip included; vitest 834 on Linux, 832 + 2 skipped on Windows; the release job skipped.
- [x] Screenshots of both dialogs reviewed
  - Smoke `5-export` (passphrase entered twice) and `6-import` (summary); a Playwright probe of the empty state's **Import servers**, the Servers buttons, the preview with a saved server marked and the passphrase field, a wrong passphrase, **Import without passwords**, a short passphrase, mismatched passphrases and a `pgconsole.toml` picked by mistake. The "Exported N servers" toast was dropped (the page can't tell whether the save dialog was cancelled) and the summary's "left as it is" grammar fixed.
- [x] All 6 spec success criteria checked, with evidence; `CAPABILITY-MAP.md` updated; branch pushed
  - 1 RPC test: an export without a passphrase holds no password and none of `settings.json`'s ciphertext. 2 RPC test: a file with passwords imports into a second data folder with its own key and the password decrypts there; the smoke round trip then runs a query with it on both systems. 3 RPC tests: a wrong passphrase, a changed host or an invalid server (`Server 2 (bad): …`) imports nothing; unit tests cover a changed iv, tag and ciphertext. 4 RPC test: the saved server keeps its name, databases and password, and the new one arrives with its databases. 5 run 50788794699 above. 6 vitest 834, `pnpm build`, `pnpm test:api`, `tsc -b`, the strict check and touched-file lint pass (the full `pnpm lint` fails only on 54 upstream files this module doesn't touch); no change under `.github/workflows/`; the release workflow is green.
- [ ] **Human review**

## Parallelization

Done in order in one session: each task builds on the one before.

## Risks and Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| Electron saves the download without asking where (no `will-download` handler today) | Med | Task 3 checks it in the packaged app without a stub; if there's no save dialog, a `will-download` handler in `desktop/` shows one |
| A slow passphrase derivation blocks the backend | Med | async `scrypt`; measured at about 250 ms here |
| A crafted file exhausts memory or CPU | Med | size, server-count and scrypt-parameter limits checked before any derivation; unit-tested |
| The smoke round trip changes the server's id, so later checks look for the tab under the old connection | Low | the check reads the new `connectionId` after the import |
| A new RPC message breaks `src/gen` consumers | Low | `pnpm gen` and `tsc -b` in each task |
