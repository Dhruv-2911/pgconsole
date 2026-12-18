import { readFile, writeFile, rename, unlink } from 'fs/promises'
import path from 'path'
import { setLoadedConfig, VALID_VENDORS } from '../config'
import type { Vendor } from '../../ai/vendors'
import { buildSettingsConfig } from './build-config'
import { getSecretCipher, loadKeyfileCipher, type SecretCipher } from './secrets'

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
}

// What callers (RPCs, UI) see: never the secret itself.
export type ServerView = Omit<StoredServer, 'password'> & { has_password: boolean; password_unreadable: boolean }
export type AIProviderView = Omit<StoredAIProvider, 'api_key'> & { has_api_key: boolean; api_key_unreadable: boolean }

interface StoreState {
  file: string
  cipher: SecretCipher
  settings: StoredSettings
}

let state: StoreState | undefined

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

export function resetSettingsStoreForTest(): void {
  state = undefined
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
  return {
    version: SETTINGS_VERSION,
    cipher: asString(obj.cipher, 'cipher'),
    servers: asArray(obj.servers, 'servers').map((s, i) => parseServer(s, `servers[${i}]`)),
    ai_providers: asArray(obj.ai_providers, 'ai_providers').map((p, i) => parseProvider(p, `ai_providers[${i}]`)),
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
