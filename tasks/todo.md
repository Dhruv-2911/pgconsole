# Tasks: ai-provider-settings

Spec: [SPEC-ai-provider-settings.md](../SPEC-ai-provider-settings.md) · Plan: [plan.md](plan.md)

Focused tests: `pnpm test --run <file>`. "Standard checks" means:

1. `npx tsc -b` (covers `src/`).
2. The strict server type check over touched server files and tests, with no errors in
   touched files (same command as in `done/server-connections-todo.md`, plus the new
   files).
3. `pnpm exec eslint <touched files>`, clean.

Run `pnpm gen` after any `.proto` change. Tests and fixtures use fake keys only.

---

## Task 1: Model lists module

**Description:** `server/lib/settings/models.ts`:
- `listModels({ vendor, apiKey, baseUrl })`: the requests from the spec's table
  (OpenAI, Anthropic with `has_more` / `after_id`, Google with `nextPageToken`,
  OpenAI-compatible `<base_url>/models`, with a Bearer header only when there's a key).
  Returns `{ id, display_name }[]`.
- **Filtering:** OpenAI's named non-text families; Google `generateContent` only.
- **Order:** newest first where the vendor gives dates; otherwise as returned.
- **Limits:** 10 s timeout, at most 10 pages, 5 MB, redirects not followed.
- **No list:** an OpenAI-compatible endpoint with no list (404, a reply that isn't JSON,
  or no `data` array) gives a typed "no model list" error.
- `describeModelsError(err, apiKey)`: plain messages with the key stripped.
- First, check each URL, header and paging parameter against the vendor's API
  reference.

**Acceptance criteria:**
- [x] For each vendor against the fake server: the right URL and auth header (none for keyless OpenAI-compatible), parsing, paging, filtering and order
- [x] 401/403 says "key rejected"; an OpenAI-compatible 404 or HTML reply gives the "no model list" result; an unused port says "can't reach"; a redirect isn't followed; no message contains the key
- [x] The response cap and timeout are covered (a slow or oversized fake reply)

**Verification:** `pnpm test --run tests/settings-models.test.ts`; standard checks

**Dependencies:** None

**Files:** `server/lib/settings/models.ts`, `tests/settings-models.test.ts`

**Scope:** M

---

## Task 2: One-request Test

**Description:** In `server/ai/vendors.ts`:
- export `testModel({ vendor, apiKey, model, baseUrl })`: `buildModel()` plus
  `generateText()` with "Reply with OK", `maxOutputTokens: 16`, `maxRetries: 0` and a
  20 s timeout. Returns `{ latencyMs }`.
- `describeAIError(err, apiKey)`: map `APICallError.statusCode` (401/403 key rejected,
  404 model or endpoint not found, 429 rate limited, other with the vendor's short
  message) and network errors (can't reach, timed out). Strip the key.

**Acceptance criteria:**
- [x] Against a fake OpenAI-compatible `/chat/completions`: success returns a latency; 403 says "key rejected"; 404 says the model wasn't found; an unused port says "can't reach"
- [x] No retries (the fake sees exactly one request); no message contains the key

**Verification:** `pnpm test --run tests/ai-test-model.test.ts`; standard checks

**Dependencies:** None

**Files:** `server/ai/vendors.ts`, `tests/ai-test-model.test.ts`

**Scope:** S

---

## Task 3: `SettingsService` AI part 1

**Description:**
- **Proto:** `proto/settings.proto` gains all six AI RPCs (`ListAIProviders`,
  `ListAIModels`, `TestAIProvider`, `SaveAIProvider`, `DeleteAIProvider`,
  `SetDefaultAIProvider`), with `optional string api_key`.
- **Store:** `findProvider` throws `SettingsNotFoundError`; add
  `setDefaultAIProvider(id)` (move to front).
- **Handlers:** list (no key; `has_api_key`, `api_key_unreadable`), save (an empty name
  gets the vendor's label: OpenAI, Anthropic, Google Gemini, or the endpoint's host),
  delete, set default. Errors are mapped as for servers.
- `ListAIModels` and `TestAIProvider` are left unimplemented until Task 4.

**Acceptance criteria:**
- [x] Each of these RPCs returns `FailedPrecondition` in TOML mode
- [x] Save, edit (key kept, replaced, cleared) and delete work. A duplicate vendor, a missing key and a bad endpoint come back as `InvalidArgument` naming the field; an unknown id gives `NotFound`
- [x] Set default moves the provider first in `getAIProviders()`; no response contains a key

**Verification:** `pnpm gen`; `pnpm test --run tests/settings-service.test.ts`; standard checks

**Dependencies:** None

**Files:** `proto/settings.proto`, `server/lib/settings/store.ts`, `server/services/settings-service.ts`, `tests/settings-service.test.ts`

**Scope:** M

---

## Task 4: `SettingsService` AI part 2

**Description:**
- **Store:** `resolveAIProviderSource(input)` returns vendor, base URL and key. It
  uses the saved key when `id` is given and the key is absent, and validates vendor and
  endpoint.
- **Handlers:**
  - `ListAIModels` returns `ok`, `models`, `no_list` and `error`.
  - `TestAIProvider` returns `ok`, `latency_ms` and `error`.

**Acceptance criteria:**
- [x] With `id` and no key, both RPCs send the saved key (the fake server records the header); with a key given, they send that one
- [x] No response contains a key; the "no model list" result arrives as `no_list: true`
- [x] `curl` against the built server in settings mode:
  - the NIM model list loads;
  - NIM Test passes with the provided key (read from the file, never printed);
  - a wrong key gives "key rejected";
  - the Ollama list loads.

**Verification:** `pnpm test --run tests/settings-service.test.ts`; build, then `curl`; standard checks

**Dependencies:** Tasks 1, 2, 3

**Files:** `server/lib/settings/store.ts`, `server/services/settings-service.ts`, `tests/settings-service.test.ts`

**Scope:** M

---

## Checkpoint A: Backend
- [x] All Checkpoint A items in `plan.md`

---

## Task 5: AI providers section

**Description:**
- **Hooks** in `src/hooks/useSettings.ts` for the AI RPCs. Every change refetches the
  settings AI list and `['ai', 'providers']`.
- **`src/components/settings/AIProvidersSection.tsx`** on `/settings`, below Servers:
  - columns: provider, name, model, endpoint, key status;
  - the default is listed first with a "Default" badge;
  - actions: Make default, Delete (confirmation names the provider);
  - **Add provider** offers only the missing vendors (it opens the Task 6 dialog;
    until then the button is disabled).

**Acceptance criteria:**
- [x] The section lists providers saved through the RPCs (or imported from TOML) with their key status
- [x] Make default and Delete take effect without a reload, and the chat's provider list follows
- [x] TOML mode shows no AI section and makes no settings calls

**Verification:** standard checks; headless-Chrome screenshot in both modes

**Dependencies:** Task 3

**Files:** `src/hooks/useSettings.ts`, `src/components/settings/AIProvidersSection.tsx`, `src/pages/Settings.tsx`

**Scope:** M

---

## Task 6: Provider dialog

**Description:** `src/components/settings/AIProviderDialog.tsx`:
- **Vendor:** a select, fixed when editing.
- **Endpoint:** OpenAI-compatible only.
- **API key:** "Unchanged" placeholder, "Clear saved key" link; optional for
  OpenAI-compatible.
- **Model:** an autocomplete field with suggestions from `ListAIModels`, filtered as
  you type, at most 100 shown.
  - The list loads when the dialog opens for a saved provider, when the key or endpoint
    field loses focus, and on the refresh button.
  - A status line shows the model count, the "no model list, type the model name" note,
    or the error.
- **Name:** optional, with the default label as placeholder.
- **Test:** shows the latency or the error.
- **Save:** closes the dialog and shows a toast; validation errors mark their field.

**Acceptance criteria:**
- [ ] Adding NIM: the list loads, a typed model is accepted, Test passes, and Save lists the provider; editing keeps the key and loads the list without retyping
  - Passed with Ollama and with a keyed fake endpoint (2026-12-20). The NIM run waits for the key: the reboot cleared it from the scratchpad. Done at Checkpoint B.
- [x] A wrong key makes Test show "key rejected"; an endpoint without a list shows the note and still allows typing and saving
- [x] Validation errors (duplicate vendor, missing key, bad endpoint) mark the field

**Verification:** standard checks; headless-Chrome flow with NIM and Ollama, with screenshots

**Dependencies:** Tasks 4, 5

**Files:** `src/components/settings/AIProviderDialog.tsx`, `src/components/settings/AIProvidersSection.tsx`

**Scope:** M

---

## Task 7: Chat follows settings

**Description:**
- **`src/lib/ai-provider-pick.ts`:** `pickProvider(selectedId, providers)` keeps a valid
  choice; otherwise it returns the first provider (the default), or nothing when there
  are none.
- **`Chat.tsx`** uses it, so a deleted provider falls back.
- **Settings-mode hints:** the chat's "AI features not configured" and
  `FunctionSchemaContent`'s tooltip link or point to Settings; TOML mode text is
  unchanged.

**Acceptance criteria:**
- [ ] Unit tests cover a valid choice, a stale choice, and no providers
- [ ] After deleting the chat's provider, the chat switches to the default; with none left it shows the hint pointing to Settings
- [ ] TOML mode hints are unchanged

**Verification:** `pnpm test --run tests/ai-provider-pick.test.ts`; standard checks; headless-Chrome check

**Dependencies:** Task 3

**Files:** `src/lib/ai-provider-pick.ts`, `tests/ai-provider-pick.test.ts`, `src/components/sql-editor/Chat.tsx`, `src/components/sql-editor/schema/FunctionSchemaContent.tsx`

**Scope:** S

---

## Checkpoint B: End to end
- [ ] All Checkpoint B items in `plan.md`
- [ ] **Human review before Checkpoint C**

---

## Checkpoint C: Complete
- [ ] All Checkpoint C items in `plan.md`
