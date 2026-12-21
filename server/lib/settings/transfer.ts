// The servers export file (connection-transfer): what each server carries, and optionally
// its saved password, encrypted with a passphrase the user picks. Saved passwords are
// encrypted with a key only this computer can read, so they travel this way instead.
// No I/O and no settings access: the store and the settings service do the rest.
import { createCipheriv, createDecipheriv, randomBytes, scrypt, type ScryptOptions } from 'crypto'
import { parse as parseToml } from 'smol-toml'

export const FILE_FORMAT = 'pgconsole-servers'
export const FILE_VERSION = 1
const MAX_FILE_BYTES = 1_000_000
const MAX_SERVERS = 1000
const MIN_PASSPHRASE = 8
// OWASP's minimum for scrypt: 128 MiB and about a quarter of a second.
const KDF = { name: 'scrypt', N: 2 ** 17, r: 8, p: 1 }
// A file may ask for at most twice that memory, so a crafted one can't exhaust it.
const MAX_KDF_MEMORY = 256 * 1024 * 1024
const MAX_KDF_P = 2
const SALT_BYTES = 16
const IV_BYTES = 12
const TAG_BYTES = 16
const KEY_BYTES = 32
const WRONG_PASSPHRASE = 'The passphrase is wrong, or the file was changed after export'
const UNSUPPORTED_KDF = "This file's password encryption settings aren't supported"

export interface ServerEntry {
  name: string
  host: string
  port: number
  username: string
  maintenance_database: string
  ssl_mode: string
  color: string | null
  ssl_ca: string | null
  ssl_cert: string | null
  ssl_key: string | null
  databases: string[]
}

export interface ReadResult {
  entries: ServerEntry[]
  hasPasswords: boolean
  // In the order of `entries`; only when the file has passwords and the passphrase was given.
  passwords?: (string | undefined)[]
}

export class TransferError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TransferError'
  }
}

interface FileServer extends ServerEntry {
  ref: string
}

interface PasswordsBlock {
  kdf: { name: string; N: number; r: number; p: number; salt: string }
  cipher: string
  iv: string
  tag: string
  ciphertext: string
}

// `passwords` are in the order of `entries` and are written only with a passphrase.
export async function writeServersFile(
  entries: ServerEntry[],
  options: { passwords?: (string | null | undefined)[]; passphrase?: string; now?: Date } = {},
): Promise<string> {
  const servers = entries.map((entry, i) => fileServer(String(i + 1), entry))
  const file: Record<string, unknown> = {
    format: FILE_FORMAT,
    version: FILE_VERSION,
    exported_at: (options.now ?? new Date()).toISOString(),
    servers,
  }
  if (options.passphrase !== undefined) {
    if (options.passphrase.length < MIN_PASSPHRASE) {
      throw new TransferError(`The passphrase must be at least ${MIN_PASSPHRASE} characters`)
    }
    const plain: Record<string, string> = {}
    options.passwords?.forEach((password, i) => {
      if (password) plain[String(i + 1)] = password
    })
    file.passwords = await encrypt(JSON.stringify(plain), options.passphrase, authenticatedData(servers))
  }
  return `${JSON.stringify(file, null, 2)}\n`
}

export async function readServersFile(content: string, passphrase?: string): Promise<ReadResult> {
  if (Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES) {
    throw new TransferError("The file is larger than 1 MB, so it isn't a pgconsole servers file")
  }
  let file: unknown
  try {
    file = JSON.parse(content)
  } catch {
    throw new TransferError(
      isPgconsoleToml(content)
        ? 'This is a pgconsole.toml file: use Import pgconsole.toml for it'
        : "This file isn't a pgconsole servers file: it isn't JSON",
    )
  }
  if (!isObject(file) || file.format !== FILE_FORMAT) {
    throw new TransferError("This file isn't a pgconsole servers file")
  }
  if (file.version !== FILE_VERSION) {
    throw new TransferError(
      typeof file.version === 'number' && file.version > FILE_VERSION
        ? `This file was made by a newer pgconsole (servers file version ${file.version}); update pgconsole to import it`
        : `This servers file has an unknown version: ${JSON.stringify(file.version)}`,
    )
  }
  if (!Array.isArray(file.servers)) {
    throw new TransferError("This file isn't a pgconsole servers file: it has no server list")
  }
  if (file.servers.length > MAX_SERVERS) {
    throw new TransferError('The file has more than 1,000 servers')
  }
  const parsed = file.servers.map((raw, i) => parseServer(raw, i + 1))
  if (new Set(parsed.map((s) => s.ref)).size !== parsed.length) {
    throw new TransferError("This file's servers don't each have their own ref")
  }
  const entries = parsed.map((s) => s.entry)
  if (file.passwords === undefined) return { entries, hasPasswords: false }

  const block = parsePasswordsBlock(file.passwords)
  if (passphrase === undefined) return { entries, hasPasswords: true }
  const servers = parsed.map((s) => fileServer(s.ref, s.entry))
  const plain = parsePasswords(await decrypt(block, passphrase, authenticatedData(servers)))
  return { entries, hasPasswords: true, passwords: parsed.map((s) => plain[s.ref]) }
}

// One server as the file holds it, in a fixed field order: the encrypted passwords are
// bound to exactly these bytes.
function fileServer(ref: string, entry: ServerEntry): FileServer {
  return {
    ref,
    name: entry.name,
    host: entry.host,
    port: entry.port,
    username: entry.username,
    maintenance_database: entry.maintenance_database,
    ssl_mode: entry.ssl_mode,
    color: entry.color,
    ssl_ca: entry.ssl_ca,
    ssl_cert: entry.ssl_cert,
    ssl_key: entry.ssl_key,
    databases: entry.databases,
  }
}

// Any change to a server (its host, say) makes the passwords fail to decrypt, so an edited
// file can't send a password to another host.
function authenticatedData(servers: FileServer[]): Buffer {
  return Buffer.from(JSON.stringify(servers), 'utf8')
}

async function encrypt(plaintext: string, passphrase: string, additionalData: Buffer): Promise<PasswordsBlock> {
  const salt = randomBytes(SALT_BYTES)
  const key = await deriveKey(passphrase, salt, KDF)
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES })
  cipher.setAAD(additionalData)
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return {
    kdf: { ...KDF, salt: salt.toString('base64') },
    cipher: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  }
}

async function decrypt(block: PasswordsBlock, passphrase: string, additionalData: Buffer): Promise<string> {
  const key = await deriveKey(passphrase, Buffer.from(block.kdf.salt, 'base64'), block.kdf)
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(block.iv, 'base64'), { authTagLength: TAG_BYTES })
    decipher.setAAD(additionalData)
    decipher.setAuthTag(Buffer.from(block.tag, 'base64'))
    return Buffer.concat([decipher.update(Buffer.from(block.ciphertext, 'base64')), decipher.final()]).toString('utf8')
  } catch {
    throw new TransferError(WRONG_PASSPHRASE)
  }
}

function deriveKey(passphrase: string, salt: Buffer, { N, r, p }: { N: number; r: number; p: number }): Promise<Buffer> {
  // Node refuses more than 32 MiB unless told; parsePasswordsBlock has already capped it.
  const options: ScryptOptions = { N, r, p, maxmem: 2 * 128 * N * r }
  return new Promise((resolve, reject) => {
    scrypt(passphrase, salt, KEY_BYTES, options, (err, key) => (err ? reject(err) : resolve(key)))
  })
}

function parseServer(raw: unknown, position: number): { ref: string; entry: ServerEntry } {
  const fail = (problem: string): never => {
    throw new TransferError(`This file's server ${position} is malformed: ${problem}`)
  }
  if (!isObject(raw)) return fail('it is not an object')
  const text = (field: string): string => (typeof raw[field] === 'string' ? (raw[field] as string) : fail(`${field} must be text`))
  const textOrNull = (field: string): string | null =>
    raw[field] === undefined || raw[field] === null ? null : typeof raw[field] === 'string' ? (raw[field] as string) : fail(`${field} must be text`)
  if (!Number.isInteger(raw.port)) fail('port must be a whole number')
  const databases = raw.databases ?? []
  if (!Array.isArray(databases) || !databases.every((d) => typeof d === 'string')) fail('databases must be a list of names')
  const ref = text('ref')
  const entry: ServerEntry = {
    name: text('name'),
    host: text('host'),
    port: raw.port as number,
    username: text('username'),
    maintenance_database: text('maintenance_database'),
    ssl_mode: text('ssl_mode'),
    color: textOrNull('color'),
    ssl_ca: textOrNull('ssl_ca'),
    ssl_cert: textOrNull('ssl_cert'),
    ssl_key: textOrNull('ssl_key'),
    databases: databases as string[],
  }
  return { ref, entry }
}

// Checked before any key derivation, so a file can't ask for more than MAX_KDF_MEMORY.
function parsePasswordsBlock(raw: unknown): PasswordsBlock {
  const fail = (): never => {
    throw new TransferError(UNSUPPORTED_KDF)
  }
  if (!isObject(raw) || !isObject(raw.kdf) || raw.cipher !== 'aes-256-gcm') return fail()
  const { name, N, r, p, salt } = raw.kdf
  const sized = (value: unknown, bytes: number) => typeof value === 'string' && Buffer.from(value, 'base64').length === bytes
  const power = (n: unknown): n is number => Number.isInteger(n) && (n as number) > 1 && ((n as number) & ((n as number) - 1)) === 0
  if (name !== 'scrypt' || !power(N) || !Number.isInteger(r) || !Number.isInteger(p)) return fail()
  if ((r as number) < 1 || (p as number) < 1 || (p as number) > MAX_KDF_P || 128 * N * (r as number) > MAX_KDF_MEMORY) return fail()
  if (!sized(salt, SALT_BYTES) || !sized(raw.iv, IV_BYTES) || !sized(raw.tag, TAG_BYTES) || typeof raw.ciphertext !== 'string') return fail()
  return raw as unknown as PasswordsBlock
}

function parsePasswords(plaintext: string): Record<string, string> {
  let plain: unknown
  try {
    plain = JSON.parse(plaintext)
  } catch {
    throw new TransferError(WRONG_PASSPHRASE)
  }
  if (!isObject(plain) || !Object.values(plain).every((v) => typeof v === 'string')) {
    throw new TransferError(WRONG_PASSPHRASE)
  }
  return plain as Record<string, string>
}

function isPgconsoleToml(content: string): boolean {
  try {
    const toml = parseToml(content)
    return 'connections' in toml || 'general' in toml
  } catch {
    return false
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
