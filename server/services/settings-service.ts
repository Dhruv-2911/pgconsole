import { stat } from "fs/promises"
import path from "path"
import { ConnectError, Code } from "@connectrpc/connect"
import { getExportFileRegistry } from "../lib/export-file"
import type { ServiceImpl } from "@connectrpc/connect"
import { SettingsService } from "../../src/gen/settings_connect"
import { AIProviderInput as AIProviderInputMessage, ServerInput as ServerInputMessage } from "../../src/gen/settings_pb"
import { getConfigMode, parseConfig } from "../lib/config"
import { describeConnectionError, testServer as runServerTest } from "../lib/settings/discovery"
import { clearServerCaches, forgetDiscoveryStatus, getDiscoveryStatus, refreshServerDatabases } from "../lib/settings/refresh"
import { importFromToml } from "../lib/settings/toml-import"
import { readServersFile, TransferError, writeServersFile } from "../lib/settings/transfer"
import { describeModelsError, listModels, ModelsError } from "../lib/settings/models"
import { describeAIError, testModel } from "../ai/vendors"
import { pgDumpVersion } from "../lib/pg-tools"
import {
  addImportedServers,
  checkImportedServers,
  deleteAIProvider,
  deleteServer,
  exportServerEntries,
  getPgDumpPath,
  listAIProviders,
  listServers,
  resolveAIProviderSource,
  resolveConnectionDetails,
  setDefaultAIProvider,
  setPgDumpPath,
  upsertAIProvider,
  upsertServer,
  SettingsNotFoundError,
  SettingsValidationError,
  type AIProviderInput,
  type AIProviderView,
  type ServerInput,
  type ServerView,
} from "../lib/settings/store"
import type { Vendor } from "../ai/vendors"

function requireSettingsMode(): void {
  if (getConfigMode() !== "settings") {
    throw new ConnectError("Settings are managed by pgconsole.toml", Code.FailedPrecondition)
  }
}

// Turn store errors into the codes the settings page handles; the field lets the form mark it.
async function toConnectErrors<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call()
  } catch (err) {
    if (err instanceof SettingsValidationError) {
      throw new ConnectError(err.message, Code.InvalidArgument, { "settings-field": err.field })
    }
    if (err instanceof SettingsNotFoundError) {
      throw new ConnectError(err.message, Code.NotFound)
    }
    if (err instanceof TransferError) {
      throw new ConnectError(err.message, Code.InvalidArgument)
    }
    throw err
  }
}

function findServerView(id: string): ServerView {
  const server = listServers().find((s) => s.id === id)
  if (!server) {
    throw new ConnectError(`Server not found: ${id}`, Code.NotFound)
  }
  return server
}

// Empty proto fields mean "not given", so the store keeps or defaults them.
function serverInputFrom(input = new ServerInputMessage()): ServerInput {
  return {
    id: input.id || undefined,
    name: input.name.trim() || input.host,
    host: input.host,
    port: input.port,
    username: input.username,
    password: input.password,
    maintenance_database: input.maintenanceDatabase || undefined,
    ssl_mode: input.sslMode || undefined,
    color: input.color || null,
  }
}

const VENDOR_LABELS: Record<string, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  google: "Google Gemini",
}

// The name shown when the user leaves it empty: the vendor, or an OpenAI-compatible endpoint's host.
function defaultProviderName(vendor: string, baseUrl: string): string {
  if (VENDOR_LABELS[vendor]) return VENDOR_LABELS[vendor]
  try {
    return new URL(baseUrl).host || "OpenAI-compatible"
  } catch {
    return "OpenAI-compatible"
  }
}

// Empty proto fields mean "not given". The vendor is checked by the store.
function providerInputFrom(input = new AIProviderInputMessage()): AIProviderInput {
  return {
    id: input.id || undefined,
    vendor: input.vendor as Vendor,
    name: input.name.trim() || defaultProviderName(input.vendor, input.baseUrl),
    model: input.model,
    base_url: input.baseUrl || null,
    api_key: input.apiKey,
  }
}

function toProviderMessage(provider: AIProviderView) {
  return {
    id: provider.id,
    vendor: provider.vendor,
    name: provider.name ?? "",
    model: provider.model,
    baseUrl: provider.base_url ?? "",
    hasApiKey: provider.has_api_key,
    apiKeyUnreadable: provider.api_key_unreadable,
  }
}

function toServerMessage(server: ServerView) {
  const status = getDiscoveryStatus(server.id)
  return {
    id: server.id,
    name: server.name,
    host: server.host,
    port: server.port,
    username: server.username,
    hasPassword: server.has_password,
    passwordUnreadable: server.password_unreadable,
    maintenanceDatabase: server.maintenance_database,
    sslMode: server.ssl_mode,
    color: server.color ?? "",
    databases: server.databases,
    lastRefreshedAt: status?.lastRefreshedAt ?? "",
    lastError: status?.lastError ?? "",
  }
}

// yyyy-mm-dd on this computer's calendar, for the export file's name.
function localDate(date: Date): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((n) => String(n).padStart(2, "0")).join("-")
}

export const settingsServiceHandlers: ServiceImpl<typeof SettingsService> = {
  async listServers() {
    requireSettingsMode()
    return { servers: listServers().map(toServerMessage) }
  },

  async saveServer(req) {
    requireSettingsMode()
    const saved = await toConnectErrors(() => upsertServer(serverInputFrom(req.server)))
    // The host or login may have changed, so nothing cached for this server still holds.
    clearServerCaches(saved.id, saved.databases)
    const result = await refreshServerDatabases(saved.id)
    return {
      server: toServerMessage(findServerView(saved.id)),
      discovery: { ok: result.ok, databaseCount: result.databases.length, error: result.error },
    }
  },

  async deleteServer(req) {
    requireSettingsMode()
    const { databases } = findServerView(req.id)
    await toConnectErrors(() => deleteServer(req.id))
    clearServerCaches(req.id, databases)
    forgetDiscoveryStatus(req.id)
    return {}
  },

  // Connects and discovers without saving, so the form can be checked before Save.
  async testServer(req) {
    requireSettingsMode()
    const details = await toConnectErrors(async () => resolveConnectionDetails(serverInputFrom(req.server)))
    try {
      const { version, databases } = await runServerTest(details)
      return { ok: true, version, databases, error: "" }
    } catch (err) {
      return { ok: false, version: "", databases: [], error: describeConnectionError(err, details) }
    }
  },

  async refreshServerDatabases(req) {
    requireSettingsMode()
    return toConnectErrors(() => refreshServerDatabases(req.id))
  },

  // Doesn't run discovery: imported servers are refreshed when the user first opens one.
  async importToml(req) {
    requireSettingsMode()
    try {
      parseConfig(req.content)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      throw new ConnectError(`This file isn't a valid pgconsole.toml: ${message}`, Code.InvalidArgument)
    }
    const report = await importFromToml(req.content)
    return {
      serversCreated: report.servers_created,
      serversMerged: report.servers_merged,
      databasesAdded: report.databases_added,
      aiProvidersImported: report.ai_providers_imported,
      skipped: report.skipped,
    }
  },

  // Passwords go in the file only with a passphrase, encrypted with it.
  async exportServers(req) {
    requireSettingsMode()
    if (req.serverIds.length === 0) {
      throw new ConnectError("Choose at least one server to export", Code.InvalidArgument)
    }
    return toConnectErrors(async () => {
      const { entries, passwords, unreadable } = exportServerEntries(req.serverIds)
      const withPasswords = req.passphrase !== undefined
      const content = await writeServersFile(entries, withPasswords ? { passwords, passphrase: req.passphrase } : {})
      return { content, filename: `pgconsole-servers-${localDate(new Date())}.json`, passwordsLeftOut: withPasswords ? unreadable : [] }
    })
  },

  // A dry run reads the file without its passwords and saves nothing, so the dialog can
  // show what an import would add before asking for the passphrase.
  async importServers(req) {
    requireSettingsMode()
    return toConnectErrors(async () => {
      const file = await readServersFile(req.content, req.dryRun ? undefined : req.passphrase)
      const alreadySaved = checkImportedServers(file.entries)
      const servers = file.entries.map((e, i) => ({ name: e.name, host: e.host, port: e.port, username: e.username, alreadySaved: alreadySaved[i] }))
      const result = req.dryRun ? { added: 0, skipped: 0, passwordsImported: 0 } : await addImportedServers(file.entries, file.passwords)
      return {
        servers,
        hasPasswords: file.hasPasswords,
        serversAdded: result.added,
        serversSkipped: result.skipped,
        passwordsImported: result.passwordsImported,
      }
    })
  },

  async listAIProviders() {
    requireSettingsMode()
    return { providers: listAIProviders().map(toProviderMessage) }
  },

  // Suggestions for the model field. An endpoint without a list is a note, not an error.
  async listAIModels(req) {
    requireSettingsMode()
    const source = await toConnectErrors(async () => resolveAIProviderSource(providerInputFrom(req.provider)))
    try {
      const models = await listModels(source)
      return { ok: true, models: models.map((m) => ({ id: m.id, displayName: m.display_name })), noList: false, error: "" }
    } catch (err) {
      const noList = err instanceof ModelsError && err.kind === "no_list"
      return { ok: false, models: [], noList, error: describeModelsError(err, source) }
    }
  },

  // One tiny request with the form's key, model and endpoint, without saving.
  async testAIProvider(req) {
    requireSettingsMode()
    const input = providerInputFrom(req.provider)
    const target = await toConnectErrors(async () => {
      const source = resolveAIProviderSource(input)
      const model = input.model.trim()
      if (!model) throw new SettingsValidationError("model", "model is required")
      return { ...source, model }
    })
    try {
      const { latencyMs } = await testModel(target)
      return { ok: true, latencyMs, error: "" }
    } catch (err) {
      return { ok: false, latencyMs: 0, error: describeAIError(err, target) }
    }
  },

  async saveAIProvider(req) {
    requireSettingsMode()
    const saved = await toConnectErrors(() => upsertAIProvider(providerInputFrom(req.provider)))
    return { provider: toProviderMessage(saved) }
  },

  async deleteAIProvider(req) {
    requireSettingsMode()
    await toConnectErrors(() => deleteAIProvider(req.id))
    return {}
  },

  async setDefaultAIProvider(req) {
    requireSettingsMode()
    await toConnectErrors(() => setDefaultAIProvider(req.id))
    return {}
  },

  async getPgDumpPath() {
    requireSettingsMode()
    const file = getPgDumpPath()
    if (!file) return { path: "", version: "", error: "" }
    const pgDump = await pgDumpVersion(file)
    return { path: file, version: pgDump?.version ?? "", error: pgDump ? "" : `${file} doesn't run as pg_dump` }
  },

  // Runs pg_dump --version first, so only a pg_dump is saved. Empty clears it.
  async savePgDumpPath(req) {
    requireSettingsMode()
    // Saving runs the file with --version, and only the desktop app dumps: the browser version
    // of settings mode (no sign-in) mustn't make the backend run a program it names.
    if (!getExportFileRegistry()) {
      throw new ConnectError("The pg_dump path is only used by the desktop app", Code.FailedPrecondition)
    }
    // A path copied with quotes around it, as Windows' Copy as path does.
    let file = req.path.trim()
    if (file.length > 1 && file.startsWith('"') && file.endsWith('"')) file = file.slice(1, -1).trim()
    return toConnectErrors(async () => {
      if (!file) {
        await setPgDumpPath(undefined)
        return { path: "", version: "" }
      }
      if (!path.isAbsolute(file)) throw new SettingsValidationError("pg_dump_path", `Enter the full path to pg_dump, not ${file}`)
      if (!(await stat(file).then((s) => s.isFile(), () => false))) throw new SettingsValidationError("pg_dump_path", `There's no file at ${file}`)
      const pgDump = await pgDumpVersion(file)
      if (!pgDump) throw new SettingsValidationError("pg_dump_path", `${file} isn't pg_dump: it didn't answer --version as pg_dump does`)
      await setPgDumpPath(file)
      return { path: file, version: pgDump.version }
    })
  },
}
