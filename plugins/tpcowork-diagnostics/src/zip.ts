/**
 * A minimal ZIP writer on Node's own zlib, so the desktop payload carries no archive dependency. Deflate runs on libuv's
 * thread pool, which keeps Electron's main thread responsive while compressing. Archives stay far below the 4 GiB ZIP32
 * limit because diagnostic bundles are capped at 10 MiB.
 */
import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { chmod, lstat, rename, unlink } from 'node:fs/promises'
import { promisify } from 'node:util'
import { crc32, deflateRaw } from 'node:zlib'

const deflate = promisify(deflateRaw)

export interface ZipEntry {
  /** Forward-slash path inside the archive. */
  readonly name: string
  readonly data: Buffer
  /** Modification time stored for the entry; defaults to now. */
  readonly modified?: Date
}

export interface CompressedZipEntry {
  readonly name: Buffer
  readonly body: Buffer
  readonly rawSize: number
  readonly crc: number
  readonly stored: boolean
  readonly time: number
  readonly date: number
  /** Exact bytes this entry contributes to the final ZIP (local header + central directory + name + body). */
  readonly zipBytes: number
}

/** MS-DOS date and time fields, the only timestamp ZIP32 headers carry. */
function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.min(Math.max(date.getFullYear(), 1980), 2107)
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  }
}

/** Compress one ZIP entry asynchronously once and report its exact archive footprint. */
export async function compressZipEntry(entry: ZipEntry): Promise<CompressedZipEntry> {
  const name = Buffer.from(entry.name, 'utf8')
  const compressed = await deflate(entry.data, { level: 6 })
  const stored = compressed.byteLength >= entry.data.byteLength
  const body = stored ? entry.data : compressed
  const crc = crc32(entry.data)
  const { time, date } = dosDateTime(entry.modified ?? new Date())
  return {
    name,
    body,
    rawSize: entry.data.byteLength,
    crc,
    stored,
    time,
    date,
    zipBytes: 30 + 46 + name.byteLength * 2 + body.byteLength,
  }
}

function buildZipChunks(entries: readonly CompressedZipEntry[]): Buffer[] {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4) // version needed
    local.writeUInt16LE(0x0800, 6) // UTF-8 names
    local.writeUInt16LE(entry.stored ? 0 : 8, 8)
    local.writeUInt16LE(entry.time, 10)
    local.writeUInt16LE(entry.date, 12)
    local.writeUInt32LE(entry.crc, 14)
    local.writeUInt32LE(entry.body.byteLength, 18)
    local.writeUInt32LE(entry.rawSize, 22)
    local.writeUInt16LE(entry.name.byteLength, 26)
    locals.push(local, entry.name, entry.body)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4) // version made by
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(entry.stored ? 0 : 8, 10)
    central.writeUInt16LE(entry.time, 12)
    central.writeUInt16LE(entry.date, 14)
    central.writeUInt32LE(entry.crc, 16)
    central.writeUInt32LE(entry.body.byteLength, 20)
    central.writeUInt32LE(entry.rawSize, 24)
    central.writeUInt16LE(entry.name.byteLength, 28)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, entry.name)
    offset += local.byteLength + entry.name.byteLength + entry.body.byteLength
  }
  const directory = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.byteLength, 12)
  end.writeUInt32LE(offset, 16)
  return [...locals, directory, end]
}

/** Return the exact final ZIP32 byte size of already-compressed entries. */
export function measureCompressedZipBytes(entries: readonly CompressedZipEntry[]): number {
  let total = 22
  for (const entry of entries) total += entry.zipBytes
  return total
}

/** Pack already-compressed entries into a single ZIP32 buffer without re-compressing. */
export function packCompressedZip(entries: readonly CompressedZipEntry[]): Buffer {
  return Buffer.concat(buildZipChunks(entries))
}

/** Stream already-compressed ZIP entries atomically to `targetPath` with mode `0o600`, refusing symlinks. */
export async function writeCompressedZipAtomic(
  targetPath: string,
  entries: readonly CompressedZipEntry[],
): Promise<{ sizeBytes: number; sha256: string }> {
  try {
    const existing = await lstat(targetPath)
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error('tpcowork-diagnostics: refusing to overwrite linked or non-file archive target')
    }
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
  }
  const tmpPath = `${targetPath}.tmp-${String(process.pid)}-${randomUUID()}`
  const chunks = buildZipChunks(entries)
  const hash = createHash('sha256')
  let sizeBytes = 0
  try {
    await new Promise<void>((resolve, reject) => {
      const stream = createWriteStream(tmpPath, { mode: 0o600 })
      let settled = false
      const fail = (err: unknown): void => {
        if (settled) return
        settled = true
        stream.destroy()
        reject(err instanceof Error ? err : new Error(String(err)))
      }
      stream.once('error', fail)
      stream.once('finish', () => {
        if (!settled) {
          settled = true
          resolve()
        }
      })
      let index = 0
      const pump = (): void => {
        while (index < chunks.length) {
          const chunk = chunks[index++]!
          sizeBytes += chunk.byteLength
          hash.update(chunk)
          if (!stream.write(chunk)) {
            stream.once('drain', pump)
            return
          }
        }
        stream.end()
      }
      pump()
    })
    try { await chmod(tmpPath, 0o600) } catch { /* best-effort on Windows */ }
    await rename(tmpPath, targetPath)
    return { sizeBytes, sha256: hash.digest('hex') }
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined)
    throw error
  }
}

/** Build one ZIP archive; every entry is deflated unless deflating would make it larger. */
export async function createZip(entries: readonly ZipEntry[]): Promise<Buffer> {
  const compressed: CompressedZipEntry[] = []
  for (const entry of entries) compressed.push(await compressZipEntry(entry))
  return packCompressedZip(compressed)
}
