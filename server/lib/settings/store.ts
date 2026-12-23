import { readFile, writeFile, rename, unlink } from 'fs/promises'
import { randomUUID } from 'crypto'
import path from 'path'
import { setLoadedConfig, VALID_SSL_MODES, VALID_VENDORS } from '../config'
import type { ConnectionDetails } from '../db'
import type { Vendor } from '../../ai/vendors'
import { buildSettingsConfig } from './build-config'
import { getSecretCipher, loadKeyfileCipher, type SecretCipher } from './secrets'
import type { ServerEntry } from './transfer'

export const SETTINGS_VERSION = 1
const SETTINGS_FILE = 'settings.json'

// Shape of settings.json. Secrets (password, api_key) are ciphertext from the active SecretCipher.
export interface StoredServer {
  id: string
  name: string
  host: string
  port: number
  username: string
  password: string | null
  maintenance_database: string
  ssl_mode: string
  ssl_ca: string | null
  ssl_cert: string | null
  ssl_key: string | null
  color: string | null
  databases: string[]  // last discovered list, kept so it survives restarts and offline servers
}

export interface StoredAIProvider {
  id: string
  vendor: Vendor
  name: string | null
  model: string
  base_url: string | null
  api_key: string | null
}

export interface StoredSettings {
  version: typeof SETTINGS_VERSION
  cipher: string
  servers: StoredServer[]
  ai_providers: StoredAIProvider[]
  pg_dump_path?: string  // the pg_dump chosen in Settings; files written before it have none
}

// What callers (RPCs, UI) see: never the secret itself.
export type ServerView = Omit<StoredServer, 'password'> & { has_password: boolean; password_unreadable: boolean }
export type AIProviderView = Omit<StoredAIProvider, 'api_key'> & { has_api_key: boolean; api_key_unreadable: boolean }

// What callers send to create (no id) or update (id) a server.
export interface ServerInput {
  id?: string
  name: string
  host: string
  port: number
  username: string
  password?: string | null  // undefined keeps the stored value; null or '' clears it
  maintenance_database?: string
  ssl_mode?: string
  ssl_ca?: string | null
  ssl_cert?: string | null
  ssl_key?: string | null
  color?: string | null
}

// What callers send to create (no id) or update (id) an AI provider.
export interface AIProviderInput {
  id?: string
  vendor: Vendor
  name?: string | null
  model: string
  base_url?: string | null  // required for openai-compatible; ignored for other vendors
  api_key?: string | null   // undefined keeps the stored value; null or '' clears it
}

// Invalid input. `field` names the offending field so the UI can point at it.
export class SettingsValidationError extends Error {
  readonly field: string

  constructor(field: string, message: string) {
    super(message)
    this.name = 'SettingsValidationError'
    this.field = field
  }
}

export class SettingsNotFoundError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SettingsNotFoundError'
  }
}

interface StoreState {
  file: string
  cipher: SecretCipher
  settings: StoredSettings
}

let state: StoreState | undefined
let writeQueue: Promise<unknown> = Promise.resolve()

// Load <dataDir>/settings.json (creating it if missing) and make it the live config.
// Uses the cipher set with setSecretCipher(), or the keyfile cipher when none was set.
export async function initSettingsStore(dataDir: string): Promise<void> {
  const cipher = getSecretCipher() ?? await loadKeyfileCipher(dataDir)
  const file = path.join(dataDir, SETTINGS_FILE)
  const settings = await loadSettingsFile(file, cipher.id)
  state = { file, cipher, settings }
  applyConfig()
}

export function listServers(): ServerView[] {
  const { settings, cipher } = requireState()
  return settings.servers.map(({ password, ...server }) => ({
    ...server,
    databases: [...server.databases],
    has_password: password !== null,
    password_unreadable: password !== null && tryDecrypt(cipher, password) === undefined,
  }))
}

export function listAIProviders(): AIProviderView[] {
  const { settings, cipher } = requireState()
  return settings.ai_providers.map(({ api_key, ...provider }) => ({
    ...provider,
    has_api_key: api_key !== null,
    api_key_unreadable: api_key !== null && tryDecrypt(cipher, api_key) === undefined,
  }))
}

// How to reach a server's maintenance database, for discovering its databases.
export function getServerConnectionDetails(id: string): ConnectionDetails {
  const { settings, cipher } = requireState()
  const server = findServer(settings, id)
  return {
    host: server.host,
    port: server.port,
    database: server.maintenance_database,
    username: server.username,
    password: tryDecrypt(cipher, server.password),
    sslMode: server.ssl_mode,
  }
}

// How to reach the server described by unsaved form input, checked like upsertServer.
// With an id and no password, it uses that server's saved password.
export function resolveConnectionDetails(input: ServerInput): ConnectionDetails {
  const { settings, cipher } = requireState()
  const existing = input.id === undefined ? undefined : findServer(settings, input.id)
  return {
    host: requiredText(input.host, 'host'),
    port: validPort(input.port),
    database: requiredText(input.maintenance_database ?? existing?.maintenance_database ?? 'postgres', 'maintenance_database'),
    username: requiredText(input.username, 'username'),
    password: input.password === undefined ? tryDecrypt(cipher, existing?.password ?? null) : input.password || undefined,
    sslMode: validSslMode(input.ssl_mode ?? existing?.ssl_mode ?? 'prefer'),
  }
}

export async function upsertServer(input: ServerInput): Promise<ServerView> {
  const id = await mutateSettings((draft, cipher) => {
    const existing = input.id === undefined ? undefined : findServer(draft, input.id)
    const server = buildServer(input, existing, cipher)
    if (existing) {
      Object.assign(existing, server)
    } else {
      draft.servers.push(server)
    }
    return server.id
  })
  return listServers().find((s) => s.id === id)!
}

export async function deleteServer(id: string): Promise<void> {
  await mutateSettings((draft) => {
    findServer(draft, id)
    draft.servers = draft.servers.filter((s) => s.id !== id)
  })
}

// Record the databases discovered on a server; each becomes a connection "<server-id>/<database>".
export async function setServerDatabases(id: string, databases: string[]): Promise<void> {
  await mutateSettings((draft) => {
    const server = findServer(draft, id)
    server.databases = validDatabases(databases)
  })
}

// The chosen servers, in saved order, as the servers export file holds them, with each
// password this computer can read. `unreadable` names the servers whose password it can't.
export function exportServerEntries(ids: string[]): { entries: ServerEntry[]; passwords: (string | undefined)[]; unreadable: string[] } {
  const { settings, cipher } = requireState()
  for (const id of ids) findServer(settings, id)
  const servers = settings.servers.filter((s) => ids.includes(s.id))
  const passwords = servers.map((s) => tryDecrypt(cipher, s.password))
  return {
    entries: servers.map((s) => ({
      name: s.name,
      host: s.host,
      port: s.port,
      username: s.username,
      maintenance_database: s.maintenance_database,
      ssl_mode: s.ssl_mode,
      color: s.color,
      ssl_ca: s.ssl_ca,
      ssl_cert: s.ssl_cert,
      ssl_key: s.ssl_key,
      databases: [...s.databases],
    })),
    passwords,
    unreadable: servers.filter((s, i) => s.password !== null && passwords[i] === undefined).map((s) => s.name),
  }
}

// For each server in an import file, whether it would be left as is: one with the same host,
// port and username is saved, or comes earlier in the file. Throws if any server is invalid.
export function checkImportedServers(entries: ServerEntry[]): boolean[] {
  const { settings, cipher } = requireState()
  return importedServers(settings.servers, entries, [], cipher).map((s) => s.alreadySaved)
}

// Add the new servers from an import file in one write; saved ones are left as they are.
// `passwords` are in the order of `entries`. Nothing is saved if any server is invalid.
export function addImportedServers(
  entries: ServerEntry[],
  passwords: (string | undefined)[] = [],
): Promise<{ added: number; skipped: number; passwordsImported: number }> {
  return mutateSettings((draft, cipher) => {
    const servers = importedServers(draft.servers, entries, passwords, cipher)
    const added = servers.filter((s) => !s.alreadySaved).map((s) => s.server)
    draft.servers.push(...added)
    return {
      added: added.length,
      skipped: servers.length - added.length,
      passwordsImported: added.filter((s) => s.password !== null).length,
    }
  })
}

export interface AIProviderSource {
  vendor: Vendor
  baseUrl?: string
  apiKey?: string
}

// Where and how to reach the provider described by unsaved form input, checked like
// upsertAIProvider. With an id and no key, it uses that provider's saved key, but only for
// the same vendor, so a saved key never goes to another vendor.
export function resolveAIProviderSource(input: AIProviderInput): AIProviderSource {
  const { settings, cipher } = requireState()
  const existing = input.id === undefined ? undefined : findProvider(settings, input.id)
  const vendor = validVendor(input.vendor)
  const sameVendor = existing?.vendor === vendor ? existing : undefined
  const baseUrl = vendor === 'openai-compatible'
    ? validBaseUrl(input.base_url === undefined ? sameVendor?.base_url ?? null : input.base_url)
    : undefined
  const apiKey = input.api_key === undefined ? tryDecrypt(cipher, sameVendor?.api_key ?? null) : input.api_key || undefined
  return { vendor, baseUrl, apiKey }
}

// At most one provider per vendor, so the vendor dropdown maps to exactly one saved provider.
export async function upsertAIProvider(input: AIProviderInput): Promise<AIProviderView> {
  const id = await mutateSettings((draft, cipher) => {
    const existing = input.id === undefined ? undefined : findProvider(draft, input.id)
    const provider = buildProvider(input, existing, cipher)
    if (draft.ai_providers.some((p) => p.vendor === provider.vendor && p.id !== provider.id)) {
      throw new SettingsValidationError('vendor', `A ${provider.vendor} provider already exists`)
    }
    if (existing) {
      Object.assign(existing, provider)
    } else {
      draft.ai_providers.push(provider)
    }
    return provider.id
  })
  return listAIProviders().find((p) => p.id === id)!
}

export async function deleteAIProvider(id: string): Promise<void> {
  await mutateSettings((draft) => {
    findProvider(draft, id)
    draft.ai_providers = draft.ai_providers.filter((p) => p.id !== id)
  })
}

// The first provider is the default: features without a provider picker use it.
export async function setDefaultAIProvider(id: string): Promise<void> {
  await mutateSettings((draft) => {
    const provider = findProvider(draft, id)
    draft.ai_providers = [provider, ...draft.ai_providers.filter((p) => p.id !== id)]
  })
}

// Apply `change` to a copy of the settings, persist it, then make it live. Changes run one
// at a time, in call order; if `change` throws or the write fails, nothing changes.
export function mutateSettings<T>(change: (draft: StoredSettings, cipher: SecretCipher) => T): Promise<T> {
  const run = writeQueue.then(async () => {
    const current = requireState()
    const draft = structuredClone(current.settings)
    const result = change(draft, current.cipher)
    draft.cipher = current.cipher.id
    await writeFileAtomic(current.file, serialize(draft))
    current.settings = draft
    applyConfig()
    return result
  })
  writeQueue = run.catch(() => {})
  return run
}

// The pg_dump chosen in Settings, for dumps; none outside settings mode.
export function getPgDumpPath(): string | undefined {
  return state?.settings.pg_dump_path
}

// Checked by the caller (it runs pg_dump --version); undefined clears it.
export async function setPgDumpPath(file: string | undefined): Promise<void> {
  await mutateSettings((draft) => {
    if (file) draft.pg_dump_path = file
    else delete draft.pg_dump_path
  })
}

export function resetSettingsStoreForTest(): void {
  state = undefined
  writeQueue = Promise.resolve()
}

function findServer(settings: StoredSettings, id: string): StoredServer {
  const server = settings.servers.find((s) => s.id === id)
  if (!server) {
    throw new SettingsNotFoundError(`Server not found: ${id}`)
  }
  return server
}

function buildServer(input: ServerInput, existing: StoredServer | undefined, cipher: SecretCipher): StoredServer {
  const host = requiredText(input.host, 'host')  // first: the form's name defaults to the host
  return {
    id: existing?.id ?? randomUUID(),
    name: requiredText(input.name, 'name'),
    host,
    port: validPort(input.port),
    username: requiredText(input.username, 'username'),
    password: nextSecret(input.password, existing?.password ?? null, cipher),
    maintenance_database: requiredText(input.maintenance_database ?? existing?.maintenance_database ?? 'postgres', 'maintenance_database'),
    ssl_mode: validSslMode(input.ssl_mode ?? existing?.ssl_mode ?? 'prefer'),
    ssl_ca: optionalText(input.ssl_ca, existing?.ssl_ca ?? null),
    ssl_cert: optionalText(input.ssl_cert, existing?.ssl_cert ?? null),
    ssl_key: optionalText(input.ssl_key, existing?.ssl_key ?? null),
    color: validColor(input.color === undefined ? existing?.color ?? null : input.color),
    databases: existing ? existing.databases : [],
  }
}

// Each server in an import file, checked as a saved server is. An invalid one is named by
// its place in the file, since the file may hold several with the same name.
function importedServers(
  saved: StoredServer[],
  entries: ServerEntry[],
  passwords: (string | undefined)[],
  cipher: SecretCipher,
): { server: StoredServer; alreadySaved: boolean }[] {
  const logins = new Set(saved.map(loginKey))
  return entries.map((entry, i) => {
    let server: StoredServer
    try {
      server = { ...buildServer({ ...entry, password: passwords[i] }, undefined, cipher), databases: validDatabases(entry.databases) }
    } catch (err) {
      if (!(err instanceof SettingsValidationError)) throw err
      throw new SettingsValidationError(err.field, `Server ${i + 1} (${entry.name}): ${err.message}`)
    }
    const key = loginKey(server)
    const alreadySaved = logins.has(key)
    logins.add(key)
    return { server, alreadySaved }
  })
}

function loginKey(server: StoredServer): string {
  return JSON.stringify([server.host, server.port, server.username])
}

function validDatabases(databases: string[]): string[] {
  if (databases.some((d) => typeof d !== 'string' || d === '')) {
    throw new SettingsValidationError('databases', 'database names must be non-empty strings')
  }
  return [...new Set(databases)].sort()
}

function findProvider(settings: StoredSettings, id: string): StoredAIProvider {
  const provider = settings.ai_providers.find((p) => p.id === id)
  if (!provider) {
    throw new SettingsNotFoundError(`AI provider not found: ${id}`)
  }
  return provider
}

// Same rules as [[ai.providers]] in TOML: base_url only for openai-compatible, which is
// also the only vendor that may have no API key (keyless local servers such as Ollama).
function buildProvider(input: AIProviderInput, existing: StoredAIProvider | undefined, cipher: SecretCipher): StoredAIProvider {
  const vendor = validVendor(input.vendor)
  const compatible = vendor === 'openai-compatible'
  const provider: StoredAIProvider = {
    id: existing?.id ?? randomUUID(),
    vendor,
    name: optionalText(input.name, existing?.name ?? null),
    model: requiredText(input.model, 'model'),
    base_url: compatible ? validBaseUrl(input.base_url === undefined ? existing?.base_url ?? null : input.base_url) : null,
    api_key: nextSecret(input.api_key, existing?.api_key ?? null, cipher),
  }
  if (!compatible && provider.api_key === null) {
    throw new SettingsValidationError('api_key', `api_key is required for ${vendor}`)
  }
  return provider
}

function validVendor(value: unknown): Vendor {
  if (!VALID_VENDORS.includes(value as Vendor)) {
    throw new SettingsValidationError('vendor', `vendor must be one of: ${VALID_VENDORS.join(', ')}`)
  }
  return value as Vendor
}

function validBaseUrl(value: string | null): string {
  const url = value?.trim()
  if (!url || !isHttpUrl(url)) {
    throw new SettingsValidationError('base_url', 'base_url must be an http(s) URL for openai-compatible providers')
  }
  return url
}

function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value)
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

// undefined keeps the stored secret; null or '' clears it; any other string replaces it
function nextSecret(input: string | null | undefined, stored: string | null, cipher: SecretCipher): string | null {
  if (input === undefined) return stored
  if (input === null || input === '') return null
  return cipher.encrypt(input)
}

function optionalText(input: string | null | undefined, stored: string | null): string | null {
  if (input === undefined) return stored
  const text = input?.trim()
  return text ? text : null
}

function requiredText(value: unknown, field: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) {
    throw new SettingsValidationError(field, `${field} is required`)
  }
  return text
}

function validPort(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 65535) {
    throw new SettingsValidationError('port', 'port must be an integer between 1 and 65535')
  }
  return value as number
}

function validSslMode(value: string): string {
  if (!VALID_SSL_MODES.includes(value)) {
    throw new SettingsValidationError('ssl_mode', `ssl_mode must be one of: ${VALID_SSL_MODES.join(', ')}`)
  }
  return value
}

const HEX_COLOR_RE = /^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})$/  // same rule as config.ts

function validColor(value: string | null): string | null {
  if (value !== null && !HEX_COLOR_RE.test(value)) {
    throw new SettingsValidationError('color', 'color must be a hex color such as #2f63f0')
  }
  return value
}

function requireState(): StoreState {
  if (!state) {
    throw new Error('Settings store not initialized: call initSettingsStore() first')
  }
  return state
}

function applyConfig(): void {
  const { settings, cipher } = requireState()
  setLoadedConfig(buildSettingsConfig(settings, (ciphertext) => tryDecrypt(cipher, ciphertext)))
}

function tryDecrypt(cipher: SecretCipher, ciphertext: string | null): string | undefined {
  if (ciphertext === null) return undefined
  try {
    return cipher.decrypt(ciphertext)
  } catch {
    return undefined  // wrong machine, different cipher, or tampered: treat as absent
  }
}

function emptySettings(cipherId: string): StoredSettings {
  return { version: SETTINGS_VERSION, cipher: cipherId, servers: [], ai_providers: [] }
}

function serialize(settings: StoredSettings): string {
  return JSON.stringify(settings, null, 2) + '\n'
}

async function loadSettingsFile(file: string, cipherId: string): Promise<StoredSettings> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    const empty = emptySettings(cipherId)
    await writeFileAtomic(file, serialize(empty))
    return empty
  }

  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return quarantine(file, cipherId, 'it is not valid JSON')
  }

  // Never touch a file from a newer build: it may hold data this version would drop
  const version = (raw as { version?: unknown } | null)?.version
  if (typeof version === 'number' && version > SETTINGS_VERSION) {
    throw new Error(`${file} was written by a newer version of pgconsole (settings version ${version}). Update pgconsole to open it.`)
  }

  try {
    return parseStoredSettings(raw)
  } catch (err) {
    return quarantine(file, cipherId, (err as Error).message)
  }
}

// Keep an unreadable file for the user to inspect, and start over with empty settings.
async function quarantine(file: string, cipherId: string, reason: string): Promise<StoredSettings> {
  const moved = `${file}.corrupt-${new Date().toISOString().replace(/:/g, '-')}`  // ':' is invalid in Windows file names
  await rename(file, moved)
  console.warn(`⚠ Could not read ${file} (${reason}). Moved it to ${moved} and started with empty settings.`)
  const empty = emptySettings(cipherId)
  await writeFileAtomic(file, serialize(empty))
  return empty
}

// Write to a temp file, then rename over the target, so a crash never leaves a half-written file.
async function writeFileAtomic(file: string, data: string): Promise<void> {
  const tmp = `${file}.tmp`
  await writeFile(tmp, data, { mode: 0o600 })
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(tmp, file)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      // On Windows, antivirus or search indexing can briefly lock the target file
      if ((code === 'EPERM' || code === 'EBUSY') && attempt < 5) {
        await new Promise((resolve) => setTimeout(resolve, 50 * attempt))
        continue
      }
      await unlink(tmp).catch(() => {})
      throw err
    }
  }
}

function parseStoredSettings(raw: unknown): StoredSettings {
  const obj = asObject(raw, 'settings')
  if (obj.version !== SETTINGS_VERSION) {
    throw new Error(`version must be ${SETTINGS_VERSION}`)
  }
  const pgDumpPath = asStringOrNull(obj.pg_dump_path, 'pg_dump_path')
  return {
    version: SETTINGS_VERSION,
    cipher: asString(obj.cipher, 'cipher'),
    servers: asArray(obj.servers, 'servers').map((s, i) => parseServer(s, `servers[${i}]`)),
    ai_providers: asArray(obj.ai_providers, 'ai_providers').map((p, i) => parseProvider(p, `ai_providers[${i}]`)),
    ...(pgDumpPath ? { pg_dump_path: pgDumpPath } : {}),
  }
}

function parseServer(raw: unknown, at: string): StoredServer {
  const s = asObject(raw, at)
  return {
    id: asString(s.id, `${at}.id`),
    name: asString(s.name, `${at}.name`),
    host: asString(s.host, `${at}.host`),
    port: asInteger(s.port, `${at}.port`),
    username: asString(s.username, `${at}.username`),
    password: asStringOrNull(s.password, `${at}.password`),
    maintenance_database: asString(s.maintenance_database, `${at}.maintenance_database`),
    ssl_mode: asString(s.ssl_mode, `${at}.ssl_mode`),
    ssl_ca: asStringOrNull(s.ssl_ca, `${at}.ssl_ca`),
    ssl_cert: asStringOrNull(s.ssl_cert, `${at}.ssl_cert`),
    ssl_key: asStringOrNull(s.ssl_key, `${at}.ssl_key`),
    color: asStringOrNull(s.color, `${at}.color`),
    databases: asArray(s.databases, `${at}.databases`).map((d, j) => asString(d, `${at}.databases[${j}]`)),
  }
}

function parseProvider(raw: unknown, at: string): StoredAIProvider {
  const p = asObject(raw, at)
  const vendor = asString(p.vendor, `${at}.vendor`)
  if (!VALID_VENDORS.includes(vendor as Vendor)) {
    throw new Error(`${at}.vendor is not a known vendor: ${vendor}`)
  }
  return {
    id: asString(p.id, `${at}.id`),
    vendor: vendor as Vendor,
    name: asStringOrNull(p.name, `${at}.name`),
    model: asString(p.model, `${at}.model`),
    base_url: asStringOrNull(p.base_url, `${at}.base_url`),
    api_key: asStringOrNull(p.api_key, `${at}.api_key`),
  }
}

function asObject(value: unknown, at: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${at} must be an object`)
  }
  return value as Record<string, unknown>
}

function asArray(value: unknown, at: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`${at} must be an array`)
  }
  return value
}

function asString(value: unknown, at: string): string {
  if (typeof value !== 'string') {
    throw new Error(`${at} must be a string`)
  }
  return value
}

// Missing optional fields read as null, so a hand-edited file without them still loads
function asStringOrNull(value: unknown, at: string): string | null {
  if (value === undefined || value === null) return null
  return asString(value, at)
}

function asInteger(value: unknown, at: string): number {
  if (!Number.isInteger(value)) {
    throw new Error(`${at} must be an integer`)
  }
  return value as number
}
