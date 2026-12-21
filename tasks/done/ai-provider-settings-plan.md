# Implementation Plan: ai-provider-settings

Active module: `ai-provider-settings` ([SPEC-ai-provider-settings.md](../SPEC-ai-provider-settings.md),
approved 2026-12-18). Index: [CAPABILITY-MAP.md](../CAPABILITY-MAP.md). Previous module:
[done/server-connections-plan.md](done/server-connections-plan.md).
Detailed tasks: [todo.md](todo.md). Archive both files to `tasks/done/` when the module is done.

Status: **Approved 2026-12-18.** One commit per task on `feat/desktop-settings`; push
at Checkpoint C.

## Overview

Backend first: fetching model lists, the one-request Test, then the AI provider RPCs on
`settings.v1.SettingsService`. Frontend second: the AI providers section on Settings,
the provider dialog with its live, typeable model field, and the chat changes (fallback,
default provider, settings-mode hints). Every task leaves the app working, and TOML mode
stays unchanged throughout.

## Architecture Decisions

- **Model lists are a plain module** (`server/lib/settings/models.ts`) using `fetch`.
  The built-in vendors' base URLs can be overridden, so tests run against a local
  `node:http` fake. The RPC layer only adds the settings-mode guard, saved-key lookup
  and error mapping, as with discovery.
- **Every vendor tries its models URL first,** OpenAI-compatible included. When an
  OpenAI-compatible endpoint has no list (404, a reply that isn't JSON, or no `data`
  array), the result is `ok: false` with a `no_list` flag, and the UI shows it as a note
  rather than an error.
- **Test reuses the generation path:** a new exported `testModel()` in
  `server/ai/vendors.ts` calls the existing `buildModel()` and `generateText()` with
  `maxRetries: 0`, `maxOutputTokens: 16` and a 20-second timeout. Success means the
  request succeeded; the answer text isn't checked, since reasoning models may return
  none within 16 tokens.
- **The store gains** `resolveAIProviderSource(input)`, which returns the vendor, base
  URL and key, using the saved key when `id` is given without a key, so the key never
  leaves the server process. It also gains `setDefaultAIProvider(id)`, which moves the
  provider to the front of `ai_providers`, and `findProvider` now throws
  `SettingsNotFoundError`.
- **Default provider = first in the list.** `buildSettingsConfig` already keeps the
  order, so `getAIProviders()[0]` is the default with no format change, and the chat's
  existing "select the first provider" logic picks it up.
- **The frontend refetches** the settings list and the AI service's `['ai', 'providers']`
  query after every change, so an open chat sees new, edited and deleted providers.
- **No new dependencies.** UI checks reuse the throwaway Playwright script setup in the
  scratchpad, driving the installed Google Chrome.

## Task List

### Phase 1: Backend
- [x] Task 1: Model lists module (four vendors, filtering, pagination, limits, plain errors, the "no model list" result), tested with a fake vendor server
- [x] Task 2: One-request Test (`testModel()`, `describeAIError()`), tested with a fake OpenAI-compatible server
- [x] Task 3: `SettingsService` AI part 1: proto (all six RPCs), `ListAIProviders`, `SaveAIProvider`, `DeleteAIProvider`, `SetDefaultAIProvider`
- [x] Task 4: `SettingsService` AI part 2: `ListAIModels` and `TestAIProvider` with the saved key; `curl` against NVIDIA NIM and Ollama

### Checkpoint A: Backend
- [x] Targeted and full vitest suites pass (723 tests); strict type check and lint clean on touched files
- [x] Every new RPC works over HTTP in settings mode: the NIM model list loads, NIM Test passes with the provided key and reports "key rejected" with a wrong one, and the Ollama list loads. All new RPCs return `FailedPrecondition` in TOML mode
  - 2026-12-18, `curl` against the built server:
    - **NIM:** 33 models with the typed key and with the saved key. Test with `qwen/qwen4-35b-a3b` passed in 1.2 s. A wrong key gave "key rejected (HTTP 403)"; an unknown model named the model (HTTP 404). The provider was saved as "integrate.api.nvidia.com" and survived a restart.
    - **Ollama:** 10 models, no key.
    - **Fake key against the real built-in vendors:** OpenAI 401, Anthropic 401 and Google 400 `API_KEY_INVALID` all show "key rejected"; Google's 400 is now mapped to that. Anthropic's first connection from this machine sometimes times out and the next one succeeds; this is the network, not the code.
    - **Leaks:** no response, server log or `settings.json` contains the key.
- [x] `pnpm build` and `pnpm test:api` pass (TOML regression)

### Phase 2: Frontend
- [x] Task 5: AI providers section on Settings (list, Make default, Delete) and the query hooks
  - 2026-12-20, headless Chrome against the built server, fake keys:
    - **Settings mode:** saved providers listed with their key status, the default first with its badge. Make default and Delete update the table without a reload, and `ai.v1 ListAIProviders` returns the new order.
    - **Delete confirmation:** names the provider; mentions the saved key only when there is one, and the next default only when deleting the default.
    - **TOML import:** an imported AI provider appears without a reload. This needed `useImportToml` to refresh the AI lists too; without that change the list stayed stale.
    - **TOML mode:** `/settings` shows only the TOML message and makes no settings calls.
- [x] Task 6: Provider dialog (vendor, endpoint, key, live typeable model field, name, Test, Save)
  - 2026-12-20, headless Chrome against the built server, with Ollama and a local fake OpenAI-compatible endpoint:
    - **Ollama:** the list loads on leaving the endpoint field (10 models). Clicking the model field shows them; typing "qwen3" narrows to 2. Picking `qwen3:4b` and pressing Test gives "Works · answered in 2.4 s". Save shows the "Saved localhost:11434" toast and lists the provider. Edit reloads the list, with the vendor fixed.
    - **Saved key:** Edit loads the list with the saved key ("Unchanged" placeholder) and Test passes. Saving a new model keeps the key; Test by id afterwards still passes.
    - **Errors:** a wrong key gives "The API key was rejected (HTTP 401). Check the key." for both the list and Test. An endpoint without `/models` shows the no-list note, a typed model tests fine.
    - **Field errors:** missing model, missing key, a bad endpoint (on leaving the field and on Save) and a duplicate vendor (saved from another tab) each mark their field.
    - **Leaks:** no key in the server log or the data dir.
    - **NIM:** done at Checkpoint B (2026-12-21).
- [x] Task 7: Chat follows settings: `pickProvider()` fallback, default provider, settings-mode hints
  - 2026-12-20: `tests/ai-provider-pick.test.ts` (4 tests) failed before the helper existed and passes now. Checked in headless Chrome against the built server and the `pgc-test` container:
    - **Fallback:** chose `gpt-5.2` in the chat, deleted that provider in Settings, went back. The chat switched to the default (Ollama) and saved that choice. With the old effect it showed "Select model" and kept the deleted id.
    - **No providers:** the chat shows "Add an AI provider in Settings to enable Text-to-SQL generation."; the link opens `/settings`.
    - **TOML mode:** the chat hint and its docs link are unchanged.
    - **Function panel:** the Explain tooltip text now depends on the mode. The tooltip never appears on the disabled Explain button, in either mode, and it didn't before this change either. Left as is and flagged.

### Checkpoint B: End to end
- [x] The spec's manual checks pass in headless Chrome with `pnpm dev:settings`:
  - NIM: the list loads, a typed model saves, Test passes, and the chat writes SQL against the Docker Postgres. A wrong key makes Test say the key was rejected.
  - Ollama: the list loads.
  - Make default changes which provider the editor features use.
  - Deleting the chat's provider makes it fall back.
  - TOML mode: no AI section, hints unchanged, picker byte-identical.
  - 2026-12-20 evidence so far (built server, headless Chrome, `pgc-test` container). This ran against the built server instead of `pnpm dev:settings`; the code is the same.
    - **Ollama:** the list loads (10 models), see Task 6. The chat sent `GenerateSQL` with the Ollama provider. Local `qwen3:4b` runs on the CPU here (0 of 37 layers on the GPU) and never answered. Node's fetch gave up after 5 minutes without response headers and the AI SDK retried; then the Ollama service was stopped by systemd at 20:07:56 (not by this session). The generation path predates this module, so the chat end-to-end run is left to NIM.
    - **Make default:** "Rewrite with AI" sent `RewriteSQL` with Ollama while it was the default. After Make default on OpenAI in Settings, the same action sent it with OpenAI. No restart, no reload.
    - **Chat fallback:** deleting the chat's provider switches it to the default (Task 7).
    - **TOML mode:** compared with a build of `3c5417c` (the last push, before this module) on the same config. The connection picker, `/settings` and the chat's hint panel are byte-identical. `/settings` shows no AI section and makes no settings calls.
    - **Checks:** full vitest suite 30 files / 727 tests; `pnpm build` and `pnpm test:api` pass.
    - **NIM** (2026-12-21, a burner key the user provided, passed only through an environment variable):
      - In the dialog the list loads (33 models, all shown on click). The model `qwen/qwen4-35b-a3b` was typed. The name placeholder is "integrate.api.nvidia.com".
      - Test: "Works · answered in 0.9 s". A wrong key gives "The API key was rejected (HTTP 403). Check the key."
      - Save shows a toast and lists the provider with the key "Saved". Edit loads the list with the saved key ("Unchanged") and Test passes in 0.6 s.
      - The chat used the provider with no restart. For "List each customer with the total amount of their orders, highest first" it answered in 1.9 s with a `LEFT JOIN … GROUP BY … ORDER BY total DESC` query. Run returned the 3 rows from `pgc-test`.
      - Cleanup: the key wasn't in any file, log or `settings.json`. The provider was deleted and the test data dir moved to the trash.
- [x] Screenshots of the AI section, the dialog (list loaded, Test result, "no model list" note) and the chat shared for review
- [x] **Human review before Checkpoint C** (2026-12-21: "push it now")

### Checkpoint C: Complete
- [x] All 9 spec success criteria checked, with evidence (2026-12-21):
  1. **Add, Test, Save, chat:** NIM was added from Settings: the list loaded, Test passed, and the chat used it with no reload or restart (Checkpoint B). Ollama was added the same way (Task 6). OpenAI, Anthropic and Google were checked with fake keys only: Save validation in the dialog, and each vendor's real API answers "key rejected" (Checkpoint A). Their list parsing is covered by fake-server tests. No real keys for those three were available.
  2. **Compatible endpoint, typed model:** the OpenAI-compatible provider takes an endpoint and an optional key (Ollama has none, NIM has one). Typed names not in the list were accepted: `my-typed-model`, and `qwen/qwen4-35b-a3b` on NIM.
  3. **Saved key:** Edit loads the list and passes Test with the saved key, and Save keeps it (NIM and the fake endpoint). Clearing and replacing are covered by service tests.
  4. **Plain errors:** wrong key (401/403), missing model (404, Checkpoint A), unreachable endpoint and no `/models` all give plain messages; covered by tests and seen in the browser. No message contains the key.
  5. **One per vendor, Make default:** Add offers only missing vendors, and a duplicate saved from another tab marks the vendor field. Make default moves the provider first, and the editor's Rewrite then uses it.
  6. **Chat fallback:** deleting the chat's provider switches it to the default; with none left the chat shows the Settings hint.
  7. **Modes:** in settings mode the hints point to Settings. In TOML mode the six AI RPCs return `FailedPrecondition` (service test) and the picker, `/settings` and chat hint are byte-identical to `3c5417c`. In demo mode (`--demo`, checked live) all six return `failed_precondition`, and `/settings` shows only the TOML message with no settings calls. `pnpm test:api` passes.
  8. **No key leaks:** service tests assert no key in responses. Searches of the server logs, data dirs, scratchpad, repo and notes found no key.
  9. **Checks:** listed below.
- [x] Full suite (30 files, 727 tests), `pnpm build`, `pnpm test:api` and the strict check pass on `5e731b6`; only plan files changed after that. `npx tsc -b` passes on `HEAD`. Lint across all 16 files this module touched: 0 errors, 1 warning (`availableSchemas` in `Chat.tsx`, present before this module).
- [x] `CAPABILITY-MAP.md` updated; push to `origin/feat/desktop-settings`; the NIM key was never written to disk this time (environment variable only), and the earlier key file was already gone after the reboot

## Parallelization

Tasks 1, 2 and 3 are independent. Task 4 needs all three; Task 5 needs 3; Task 6 needs
4 and 5; Task 7 needs 3. Done in order in one session; no parallel agents needed.

## Risks and Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| A vendor's model-list URL, header or paging differs from what the spec says | Medium | Task 1 checks each against the vendor's API reference first. Fake-server tests pin the request shape; only NIM and Ollama are checked for real. |
| AI SDK errors differ by vendor, or carry request details | Medium | Map by `APICallError.statusCode` and network error codes; strip the key from any message; tests assert no key appears. |
| Test against a reasoning model returns no text within 16 tokens | Low | Success means the request succeeded, whatever the text. |
| Long model lists (OpenRouter has hundreds) | Low | The field filters as you type and shows at most 100 matches. |
| Exposing the real NIM key during manual checks | High | Commands read it from the owner-only file; the Playwright script fills the dialog from the file; the key field is masked in screenshots; it's never logged; the file goes to the trash at Checkpoint C. |
| `ListAIModels` fetches a URL the user typed | Low | Settings mode listens on loopback only, behind the Host guard; http(s) only; no redirects; 10 s and 5 MB caps. |
| NIM free-tier rate limits | Low | A handful of requests; Test runs only on click. |
| The chat keeps a per-connection provider choice in localStorage that may point at a deleted provider | Low | `pickProvider()` keeps a valid choice and falls back otherwise; unit-tested. |

## Open Questions

None.
