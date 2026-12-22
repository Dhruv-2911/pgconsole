import { open, type FileHandle } from 'fs/promises'
import { Readable, pipeline } from 'stream'
import { createInflateRaw } from 'zlib'

// A zip read through its central directory, so its parts can be read in any order: an
// .xlsx may store a sheet before the shared strings it needs. Each part is inflated as it
// is read, so a big sheet is never held whole, by Node's zlib in 16 KB pieces (fflate's
// streaming inflate allocates a fresh buffer of up to a megabyte for every chunk, which left
// over 100 MB of freed memory in the process at a million rows).

const EOCD = 0x06054b50
const EOCD64_LOCATOR = 0x07064b50
const EOCD64 = 0x06064b50
const CENTRAL = 0x02014b50
const LOCAL = 0x04034b50
const READ_SIZE = 64 * 1024

export class ZipFormatError extends Error {}

interface ZipEntry {
  method: number
  flags: number
  compressedSize: number
  localOffset: number
}

export interface ZipFile {
  has(name: string): boolean
  read(name: string): AsyncGenerator<Uint8Array>
  close(): Promise<void>
}

export async function openZip(filePath: string): Promise<ZipFile> {
  const file = await open(filePath, 'r')
  let entries: Map<string, ZipEntry>
  try {
    entries = await centralDirectory(file)
  } catch (err) {
    await file.close()
    throw err
  }
  let closed = false
  return {
    has: (name) => entries.has(name),
    read: (name) => {
      const entry = entries.get(name)
      if (!entry) throw new ZipFormatError(`no part ${name}`)
      return readEntry(file, entry)
    },
    close: async () => {
      if (closed) return
      closed = true
      await file.close()
    },
  }
}

async function readAt(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length)
  const { bytesRead } = await file.read(buffer, 0, length, position)
  return buffer.subarray(0, bytesRead)
}

async function centralDirectory(file: FileHandle): Promise<Map<string, ZipEntry>> {
  const { size } = await file.stat()
  const tailLength = Math.min(size, 22 + 0xffff) // the record, and a comment of up to 64 KB
  const tail = await readAt(file, size - tailLength, tailLength)
  let at = -1
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === EOCD) {
      at = i
      break
    }
  }
  if (at < 0) throw new ZipFormatError('not a zip')
  let count = tail.readUInt16LE(at + 10)
  let directorySize = tail.readUInt32LE(at + 12)
  let directoryOffset = tail.readUInt32LE(at + 16)
  if (count === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    const locator = at - 20
    if (locator < 0 || tail.readUInt32LE(locator) !== EOCD64_LOCATOR) throw new ZipFormatError('no zip64 locator')
    const record = await readAt(file, Number(tail.readBigUInt64LE(locator + 8)), 56)
    if (record.length < 56 || record.readUInt32LE(0) !== EOCD64) throw new ZipFormatError('no zip64 record')
    count = Number(record.readBigUInt64LE(32))
    directorySize = Number(record.readBigUInt64LE(40))
    directoryOffset = Number(record.readBigUInt64LE(48))
  }

  const directory = await readAt(file, directoryOffset, directorySize)
  if (directory.length < directorySize) throw new ZipFormatError('truncated central directory')
  const entries = new Map<string, ZipEntry>()
  let p = 0
  for (let i = 0; i < count; i++) {
    if (p + 46 > directory.length || directory.readUInt32LE(p) !== CENTRAL) throw new ZipFormatError('bad central directory')
    const nameLength = directory.readUInt16LE(p + 28)
    const extraLength = directory.readUInt16LE(p + 30)
    const commentLength = directory.readUInt16LE(p + 32)
    let uncompressedSize = directory.readUInt32LE(p + 24)
    let compressedSize = directory.readUInt32LE(p + 20)
    let localOffset = directory.readUInt32LE(p + 42)
    const name = directory.toString('utf8', p + 46, p + 46 + nameLength)
    // zip64: the 64-bit values of the fields set to 0xffffffff, in this order
    const extraEnd = p + 46 + nameLength + extraLength
    for (let e = p + 46 + nameLength; e + 4 <= extraEnd; e += 4 + directory.readUInt16LE(e + 2)) {
      if (directory.readUInt16LE(e) !== 0x0001) continue
      let q = e + 4
      if (uncompressedSize === 0xffffffff) {
        uncompressedSize = Number(directory.readBigUInt64LE(q))
        q += 8
      }
      if (compressedSize === 0xffffffff) {
        compressedSize = Number(directory.readBigUInt64LE(q))
        q += 8
      }
      if (localOffset === 0xffffffff) localOffset = Number(directory.readBigUInt64LE(q))
    }
    entries.set(name, {
      method: directory.readUInt16LE(p + 10),
      flags: directory.readUInt16LE(p + 8),
      compressedSize,
      localOffset,
    })
    p = extraEnd + commentLength
  }
  return entries
}

async function* readEntry(file: FileHandle, entry: ZipEntry): AsyncGenerator<Uint8Array> {
  if (entry.flags & 1) throw new ZipFormatError('encrypted')
  if (entry.method !== 0 && entry.method !== 8) throw new ZipFormatError(`compression method ${entry.method}`)
  const local = await readAt(file, entry.localOffset, 30)
  if (local.length < 30 || local.readUInt32LE(0) !== LOCAL) throw new ZipFormatError('bad local header')
  const start = entry.localOffset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28)

  async function* stored(): AsyncGenerator<Uint8Array> {
    for (let position = start, remaining = entry.compressedSize; remaining > 0;) {
      const chunk = await readAt(file, position, Math.min(READ_SIZE, remaining))
      if (chunk.length === 0) throw new ZipFormatError('truncated part')
      position += chunk.length
      remaining -= chunk.length
      yield chunk
    }
  }
  if (entry.method === 0) {
    yield* stored()
    return
  }
  if (entry.compressedSize === 0) return
  // Ends the stream if the consumer stops early, and passes on a read or inflate error.
  yield* pipeline(Readable.from(stored()), createInflateRaw(), () => {})
}
