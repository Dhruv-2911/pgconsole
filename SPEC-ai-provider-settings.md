# Spec: ai-provider-settings

Module of [CAPABILITY-MAP.md](CAPABILITY-MAP.md). Depends on `settings-store` (implemented).
Status: **approved 2026-12-18**.

## Objective

In settings mode, the user sets up AI providers on the Settings page instead of in
`pgconsole.toml`:

- pick the vendor from a dropdown (OpenAI, Anthropic, Google Gemini, OpenAI-compatible);
- enter the API key, and for the one OpenAI-compatible provider also its endpoint;
- choose the model from the vendor's **live model list**, fetched with that key. The
  model field is also **typeable** for every vendor (decided 2026-12-18), because a list
  can hide or miss models the key can use, and many OpenAI-compatible servers have no
  list at all.

The AI features (chat, inline rewrite, explain, fix, risk assessment) then use these
providers with no restart, as they already do with TOML providers.

### User stories

- As a desktop user, I add my OpenAI key, pick `gpt-4o` from the list, and the chat
  works.
- As a user running Ollama, I add an OpenAI-compatible provider with the endpoint
  `http://localhost:11434/v1`, no key, and pick or type a model.
- As a user whose key was rotated, I paste the new key and press **Test** to confirm it
  works.
- As a user, I delete a provider and the chat switches to a remaining one instead of
  failing.

## Scope

**In:**
- `SettingsService` RPCs for AI providers: list, test, save, delete, list models and
  set the default provider.
- Fetching the model list from the server for each vendor: `server/lib/settings/models.ts`.
- An **AI providers** section on the Settings page, with add, edit and delete dialogs.
- In settings mode, the "no AI provider" hints link to Settings instead of the TOML docs.
- Chat falls back to the first provider when its saved choice no longer exists.

**Out:**
- More than one provider per vendor (the store allows one; this is also what "one
  OpenAI-compatible provider" asks for).
- Per-feature model choices, temperature, token limits, proxies.
- Any change in TOML or demo mode beyond what is already there.
- Electron key storage (`desktop-shell` injects `safeStorage` behind `SecretCipher`).

## Assumptions

1. Settings mode only. In TOML and demo mode the new RPCs fail with
   `FailedPrecondition`, like the server RPCs.
2. Model lists are fetched **by the local server**, never by the browser. Saved keys
   never reach the browser, and the vendors block browser requests anyway (CORS).
3. The list loads when the dialog opens for a saved provider and after the key or
   endpoint is entered (when the field loses focus), plus on a refresh button. Nothing
   polls in the background.
4. Save doesn't require the model list to load or Test to pass, so a provider can be
   saved while offline with a typed model.
5. No new dependencies: plain `fetch` (Node 22).
6. **A model list doesn't prove the key works.** Some OpenAI-compatible services serve
   their list to anyone: NVIDIA NIM returned the same 33 models with a valid key, no
   key and a wrong key (checked 2026-12-18), while its chat endpoint answered a wrong
   key with 403. So **Test** sends one tiny generation request, and the model list only
   provides choices.

## Design

### RPCs: added to `settings.v1.SettingsService`

| RPC | Request | Response | Notes |
|---|---|---|---|
| `ListAIProviders` | — | `providers[]` | `id`, `vendor`, `name`, `model`, `base_url`, `has_api_key`, `api_key_unreadable`. Never the key. |
| `ListAIModels` | `vendor`, `base_url`, `optional api_key`, `id` | `ok`, `models[] {id, display_name}`, `error` | Calls the vendor with the given key. With `id` and no key, it uses the saved key, so editing works without retyping. |
| `TestAIProvider` | same fields as `SaveAIProvider` | `ok`, `latency_ms`, `error` | Sends one tiny request ("Reply with OK", at most 16 output tokens) through the existing AI SDK path with the chosen model, **without saving**. Checks the key, the model and the endpoint together. With `id` and no key, it uses the saved key. |
| `SaveAIProvider` | `vendor`, `name`, `model`, `base_url`, `optional api_key`, `id` | `provider` | `upsertAIProvider`. Absent key keeps the saved one, `""` clears it. An empty name defaults to the vendor's label (OpenAI, Anthropic, Google Gemini, or the endpoint's host). |
| `DeleteAIProvider` | `id` | — | |
| `SetDefaultAIProvider` | `id` | — | Moves the provider to the front of the stored list (no file format change). Features without a provider picker (inline rewrite, explain, fix, risk assessment) use the first provider, and the chat selects it by default. |

- **Errors**, as for servers: `SettingsValidationError` becomes `InvalidArgument`
  with the field in the `settings-field` header (for example `vendor` for "A openai
  provider already exists", `api_key`, `base_url`, `model`). Not found becomes
  `NotFound`.
- After any change the frontend refetches the settings list and the AI service's
  `['ai', 'providers']` query, so an open chat picks up the change.

### Model lists (`server/lib/settings/models.ts`)

| Vendor | Request | Kept |
|---|---|---|
| OpenAI | `GET https://api.openai.com/v1/models`, `Authorization: Bearer <key>` | All except OpenAI's known non-text families, matched by name (decision 2); newest first by `created` |
| Anthropic | `GET https://api.anthropic.com/v1/models?limit=1000`, `x-api-key`, `anthropic-version: 2023-06-01`; follows `has_more` / `after_id` | All, in the API's order (newest first); `display_name` shown |
| Google Gemini | `GET https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000`, `x-goog-api-key`; follows `nextPageToken` | Models whose `supportedGenerationMethods` include `generateContent`; `models/` prefix removed |
| OpenAI-compatible | `GET <base_url>/models`, `Authorization: Bearer <key>` only when a key is set | All, in the server's order (names give no reliable signal; checked on NVIDIA NIM) |

- **Limits:** 10-second timeout, at most 10 pages, 5 MB per response. Redirects are
  **not followed**, so a key header is never sent to another host.
- **Every vendor tries its models URL first, OpenAI-compatible included** (decided
  2026-12-18). If an OpenAI-compatible endpoint has no list (404, a reply that isn't
  JSON, or JSON without a `data` array), the result is a note rather than an error: "This
  endpoint has no model list. Type the model name." The field stays typeable either way.
- **Errors in plain words, never containing the key** (for model lists and Test): a
  401 or 403 says the key was rejected; a missing model says so (Test); network
  failures say the host can't be reached or timed out; anything else gives the HTTP
  status and the vendor's short message.
- **Checked 2026-12-18** against each vendor's API reference and the AI SDK's own
  requests:
  - Anthropic's reference also shows Bearer auth with an optional version header. This
    module sends `x-api-key` with `2023-06-01`, as the AI SDK does.
  - Google's reference shows the key as a `?key=` query parameter. The
    `x-goog-api-key` header the AI SDK sends keeps the key out of URLs.
  - OpenAI's list has no paging.

### Frontend

- **AI providers section** on `/settings`, below Servers: a table of provider (vendor
  label), name, model, endpoint (OpenAI-compatible only) and key status (saved / none /
  can't be read on this computer). Actions: **Edit** and **Delete** (with a
  confirmation naming the provider) and **Make default**; the default is listed first
  with a "Default" badge.
  **Add provider** offers only the vendors not yet configured, and is disabled when all
  four exist.
- **Dialog:**
  - **Vendor** (dropdown; fixed when editing).
  - **Endpoint** (OpenAI-compatible only; placeholder `http://localhost:11434/v1`).
  - **API key** (password field; "Unchanged" when a key is saved, with a "Clear saved
    key" link; optional for OpenAI-compatible).
  - **Model:** for every vendor, a text field with searchable suggestions from the live
    list (`autocomplete`). A refresh button and a status line sit next to it: "42
    models", the "no model list, type the model name" note, or the error.
  - **Name** (optional; placeholder is the default label).
  - **Test** shows "Works · answered in 0.8 s" or the error.
  - Validation errors mark their field; Save closes the dialog and shows a toast.
- **Hints in settings mode:** the chat's "AI features not configured" and the
  function panel's "Configure an AI provider in pgconsole.toml" point to Settings
  instead. TOML mode is unchanged.
- **Chat fallback:** if the provider saved for a connection no longer exists, the chat
  selects the first provider (a pure helper, unit-tested).

## Tech Stack

The existing stack: ConnectRPC (protobuf-es v1, proto3 `optional`), Vercel AI SDK for
generation (unchanged), `fetch` for model lists, React 19, TanStack Query,
`@base-ui/react` components (autocomplete, dialog, select). **No new
dependencies.**

## Commands

```bash
pnpm gen                    # after adding the RPCs to proto/settings.proto
pnpm test --run tests/settings-models.test.ts tests/settings-service.test.ts tests/ai-provider-pick.test.ts
pnpm test --run             # full vitest suite
npx tsc -b                  # frontend type check
pnpm lint                   # baseline fails (pre-existing); the bar is no new problems in touched files
pnpm build && pnpm test:api # TOML regression
pnpm dev:settings           # manual checks
```

## Project Structure

```
proto/settings.proto                       AI provider RPCs (added)
server/lib/settings/models.ts              listModels(), describeModelsError() (new)
server/lib/settings/store.ts               saved key lookup for ListAIModels and Test; reorder for default
server/services/settings-service.ts        AI provider handlers
src/hooks/useSettings.ts                   AI provider query and mutation hooks
src/components/settings/AIProvidersSection.tsx, AIProviderDialog.tsx   (new)
src/pages/Settings.tsx                     adds the AI providers section
src/lib/ai-provider-pick.ts                pickProvider() for the chat fallback (new)
src/components/sql-editor/Chat.tsx         fallback + settings-mode hint
src/components/sql-editor/schema/FunctionSchemaContent.tsx   settings-mode hint
tests/settings-models.test.ts, tests/ai-provider-pick.test.ts (new); tests/settings-service.test.ts (extended)
```

## Code Style

As in `server-connections`: service handlers use `ServiceImpl`, `ConnectError` with
`Code`, and double-quoted imports. `server/lib/settings/` uses single quotes and no
semicolons. The frontend uses functional components and `src/components/ui/` primitives.

```ts
async listAIModels(req) {
  requireSettingsMode()
  const target = await toConnectErrors(async () => resolveModelSource(modelSourceFrom(req)))
  try {
    return { ok: true, models: await listModels(target), error: "" }
  } catch (err) {
    return { ok: false, models: [], error: describeModelsError(err, target) }
  }
}
```

## Testing Strategy

- **Model lists (integration):** a local `node:http` fake server stands in for each
  vendor; the built-in vendors' URLs can be overridden for tests. Check for each vendor:
  - the right auth header is sent, with no `Authorization` header for keyless
    OpenAI-compatible;
  - parsing, pagination (Anthropic `has_more`, Google `nextPageToken`), filtering and
    order;
  - 401, 404 and unreachable-host messages, none containing the key;
  - a redirect is not followed;
  - Test against a fake OpenAI-compatible `/chat/completions`: success with latency;
    a 403 gives "key rejected" without the key.
- **Service handlers (router transport, as before):**
  - every new RPC fails with `FailedPrecondition` outside settings mode;
  - save, edit (key kept, replaced or cleared) and delete;
  - the duplicate-vendor, missing-key and bad-endpoint errors name their field;
  - an empty name gets the vendor's label;
  - `ListAIModels` with `id` and no key uses the saved key (the fake server records the
    header);
  - no response contains a key.
- **Chat fallback (unit):** `pickProvider()` keeps a valid choice, falls back to the
  first provider, and returns nothing with no providers.
- **Regression:** the full suite and `pnpm test:api` pass; TOML mode shows no AI
  section and its hints are unchanged.
- **Manual (headless Chrome, `pnpm dev:settings`):**
  - NVIDIA NIM (`https://integrate.api.nvidia.com/v1`) as OpenAI-compatible, with the
    key you provided: the model list loads, Test works, a typed model saves, and the
    chat generates SQL with it. A wrong key makes Test show "key rejected".
  - Ollama on `localhost:11434` (keyless OpenAI-compatible): the model list loads.
  - OpenAI, Anthropic and Google are covered only by the fake-server tests (no keys).
  - Delete makes the chat fall back.

## Boundaries

- **Always:** keys stay in the server process and go only to the vendor's own host;
  run the suites and the strict check before each commit; commit with the noreply
  identity.
- **Ask first:** new dependencies; changes to the `settings.json` format; calling a
  vendor API with a real key that the user didn't provide for testing.
- **Never:** send a saved key to the browser; put a key in a log line, error message or
  test fixture committed to the repo; call vendor APIs from the browser.

## Success Criteria

1. In settings mode, a user can add a provider for each vendor from Settings; the model
   list loads, Test confirms the key and model work, and after Save the chat lists the
   provider with no reload or restart.
2. The OpenAI-compatible provider takes an endpoint and an optional key. Every vendor's
   model field accepts a typed name, including one not in the list.
3. Editing keeps the saved key unless it is replaced or cleared; the model list loads
   with the saved key without retyping it.
4. Test with a wrong key, a missing model or an unreachable endpoint, and a model list
   from an unreachable endpoint or one without `/models`, give a plain error that
   contains no key.
5. At most one provider per vendor; Add offers only the missing vendors. **Make default**
   moves a provider first, and features without a picker then use it.
6. Deleting the provider the chat was using makes the chat fall back to another provider
   (or show the "not configured" hint when none remain).
7. In settings mode the "no AI provider" hints point to Settings; in TOML and demo mode
   the new RPCs return `FailedPrecondition` and the UI is unchanged. `pnpm test:api`
   passes.
8. No RPC response or log line contains a key (checked in service tests and by searching
   the logs).
9. `npx tsc -b`, `pnpm build`, the full vitest suite, the strict type check on touched
   server files, and touched-file lint all pass.

## Decisions (2026-12-18)

1. **Model field:** the live list plus free typing, for every vendor.
2. **Hiding models that can't write SQL:**
   - **OpenAI:** `/v1/models` gives only `id`, `created` and `owned_by`, so the filter
     goes by name. It hides only OpenAI's known non-text families: `text-embedding-*`,
     `tts-*`, `whisper-*`, `*transcribe*`, `dall-e-*`, `gpt-image-*`, `*moderation*`,
     `*realtime*`, `*audio*`, and the legacy completion models `babbage-002` and
     `davinci-002`. Any other name is shown, so a new chat model is never hidden; a hidden
     model can still be typed.
   - **Google:** keeps models whose `supportedGenerationMethods` include
     `generateContent` (an exact capability field).
   - **Anthropic:** nothing to hide.
   - **OpenAI-compatible:** shows everything. On NVIDIA NIM, a broad name rule hid 13
     embedding, guard and PII models, but also an instruct model
     (`riva-translate-4b-instruct`), and still showed non-chat ones, so names aren't a
     reliable signal there.
   - **Test** is the real check: a model that can't chat fails it with a plain error.
3. **Default provider:** a **Make default** action.
4. **Manual check key:** an NVIDIA NIM key (OpenAI-compatible) in a temporary owner-only
   file outside the repo, moved to the trash after testing. OpenAI, Anthropic and Google
   are covered by fake-server tests only.
