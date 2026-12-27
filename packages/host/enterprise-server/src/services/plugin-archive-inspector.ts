/** Streaming gzip/tar security validator and metadata/detail extractor for npm packages and standalone skills. */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { posix } from 'node:path'
import { createGunzip } from 'node:zlib'
import yaml from 'js-yaml'
import semver from 'semver'
import { sanitizeExternalMarkdownImages as sanitizeSharedExternalMarkdownImages } from '@deepseek-ai/dsh-plugin-market-index'

/** Maximum accepted compressed archive size in bytes (512 MiB). */
export const PLUGIN_MAX_COMPRESSED_BYTES = 512 * 1024 * 1024

/** Maximum accepted total unpacked size in bytes (768 MiB). */
export const PLUGIN_MAX_UNPACKED_BYTES = 768 * 1024 * 1024

/** Maximum accepted single extracted entry size in bytes (384 MiB). */
export const PLUGIN_MAX_ENTRY_BYTES = 384 * 1024 * 1024

/** Maximum accepted entry count inside one archive. */
export const PLUGIN_MAX_ENTRIES = 10_000

/** Maximum accepted `package/package.json` size in bytes (512 KiB). */
export const PLUGIN_MAX_MANIFEST_BYTES = 512 * 1024

/** Maximum accepted single README file size in bytes (1 MiB). */
export const PLUGIN_MAX_README_BYTES = 1024 * 1024

/** Maximum accepted single locale JSON file size in bytes (256 KiB). */
export const PLUGIN_MAX_LOCALE_BYTES = 256 * 1024

/** Maximum accepted single README image asset size in bytes (5 MiB). */
export const PLUGIN_MAX_ASSET_BYTES = 5 * 1024 * 1024

/** Maximum accepted combined README image assets size in bytes (20 MiB). */
export const PLUGIN_MAX_TOTAL_ASSETS_BYTES = 20 * 1024 * 1024

/** Maximum accepted combined detail text size in bytes across README, locale, and referenced detail markdown (4 MiB). */
export const MAX_DETAIL_TEXT_TOTAL_BYTES = 4 * 1024 * 1024

/** Maximum accepted number of buffered detail text files per package archive. */
export const MAX_DETAIL_TEXT_FILES = 64

/** Maximum accepted `SKILL.md` or `skill.json` size in bytes (256 KiB). */
export const SKILL_MAX_FILE_BYTES = 256 * 1024

const TAR_BLOCK_SIZE = 512
const MAX_PAX_BYTES = 1024 * 1024
const MAX_LONG_LINK_BYTES = 64 * 1024
const NPM_PACKAGE_NAME_MAX_LENGTH = 214
const NPM_PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/u
const SKILL_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/u
const DRIVE_PREFIX_PATTERN = /^[A-Za-z]:/u
const BLOCKED_LIFECYCLE_SCRIPTS = ['preinstall', 'install', 'postinstall'] as const

const ALLOWED_IMAGE_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
}

/** Error codes reported when streaming archive inspection rejects an archive. */
export type ArchiveInspectionErrorCode = 'unsafe_archive' | 'invalid_archive' | 'payload_too_large'

/** Typed failure thrown during archive security validation or manifest parsing. */
export class ArchiveInspectionError extends Error {
  /**
   * @param code - Stable error classification for HTTP mapping.
   * @param message - Safe Chinese diagnostic message.
   * @param lifecycleScripts - Blocked lifecycle script names when applicable.
   */
  constructor(
    readonly code: ArchiveInspectionErrorCode,
    message: string,
    readonly lifecycleScripts: readonly string[] = [],
  ) {
    super(message)
    this.name = 'ArchiveInspectionError'
  }
}

/** Streaming limits accepted by archive inspection routines. */
export interface ArchiveStreamLimits {
  /** Maximum compressed `.tgz`/`.tar.gz` file size in bytes. */
  readonly maxCompressedBytes?: number
  /** Maximum total decompressed byte count across all entries. */
  readonly maxUnpackedBytes?: number
  /** Maximum decompressed size of any single file entry. */
  readonly maxEntryBytes?: number
  /** Maximum number of tar entries allowed. */
  readonly maxEntries?: number
}

/** Digest and size metadata captured while streaming a compressed archive. */
export interface ArchiveDigests {
  readonly compressedBytes: number
  readonly unpackedBytes: number
  readonly fileCount: number
  readonly sha256: string
  readonly shasum: string
  readonly integrity: string
}

/** Normalized tar entry header delivered to streaming entry consumers. */
export interface TarEntryInfo {
  /** Normalized POSIX path without a trailing slash. */
  readonly name: string
  /** Entry kind (`file` or `directory`). */
  readonly type: 'file' | 'directory'
  /** Exact entry payload size in bytes (always 0 for directories). */
  readonly size: number
}

/** Flow-control handle passed to streaming tar consumers that need disk-write backpressure. */
export interface TarStreamControls {
  /** Pause decompression and upstream reads until {@link resume} is called. */
  pause(): void
  /** Resume decompression and upstream reads after backpressure clears. */
  resume(): void
}

/** Streaming consumer returning optional per-entry chunk handling. */
export interface TarEntryReceiver {
  onChunk?: (chunk: Buffer) => void
  onEnd?: () => void
}

/** Extracted README, locale JSON, and referenced image assets for one npm package version. */
export interface ExtractedPackageDetail {
  readonly files: Readonly<Record<string, string>>
  readonly defaultReadme: string | null
  readonly assets: ReadonlyMap<string, Buffer>
}

/** Result returned by {@link inspectNpmTarballFile}. */
export interface NpmTarballInspection extends ArchiveDigests {
  readonly name: string
  readonly version: string
  readonly manifest: Record<string, unknown>
  readonly packageJsonRaw: string
  readonly dependencies: Readonly<Record<string, string>>
  readonly peerDependencies: Readonly<Record<string, string>>
  readonly enginesDsh: string | null
  readonly enginesNode: string | null
  readonly detail: ExtractedPackageDetail
}

/** Result returned by {@link inspectSkillArchiveFile}. */
export interface SkillArchiveInspection extends ArchiveDigests {
  readonly skillName: string
  readonly version: string
  readonly titleZh: string | null
  readonly titleEn: string | null
  readonly descriptionZh: string | null
  readonly descriptionEn: string | null
  readonly category: string
  readonly tags: readonly string[]
  readonly architectures: readonly string[]
  readonly runtimeCondition: string | null
  readonly prerequisites: string | null
  readonly license: string | null
  readonly skillMarkdown: string
}

/**
 * Check whether a string is a valid lowercase npm package name within npm's length limit.
 * @param value - Candidate package name.
 * @returns True when valid.
 */
export function isValidNpmPackageName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= NPM_PACKAGE_NAME_MAX_LENGTH && NPM_PACKAGE_NAME_PATTERN.test(value)
}

/**
 * Check whether a string is a valid standalone skill directory slug.
 * @param value - Candidate skill name.
 * @returns True when valid.
 */
export function isValidSkillSlug(value: unknown): value is string {
  return typeof value === 'string' && SKILL_SLUG_PATTERN.test(value)
}

/**
 * Resolve the MIME type for a whitelisted README/detail image asset path.
 * @param relPath - Normalized relative POSIX asset path.
 * @returns MIME type string, or undefined when the extension is not allowed.
 */
export function imageMimeForPath(relPath: string): string | undefined {
  const ext = posix.extname(relPath).toLowerCase()
  return ALLOWED_IMAGE_MIME[ext]
}

/**
 * Normalize and validate a relative POSIX path, rejecting traversal, drive letters, backslashes, and control chars.
 * @param rawPath - Untrusted tar entry path or relative asset path.
 * @returns Normalized relative path without trailing slash, or undefined when unsafe.
 */
export function normalizeSafeRelativePath(rawPath: string): string | undefined {
  if (rawPath === '' || rawPath.includes('\\') || CONTROL_CHAR_PATTERN.test(rawPath) || rawPath.startsWith('/')) {
    return undefined
  }
  const trimmed = rawPath.replace(/\/+$/u, '')
  if (trimmed === '') return undefined
  const parts = trimmed.split('/')
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..' || DRIVE_PREFIX_PATTERN.test(part)) {
      return undefined
    }
  }
  return parts.join('/')
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isAllZeroBlock(block: Buffer): boolean {
  for (let i = 0; i < block.length; i++) {
    if (block[i] !== 0) return false
  }
  return true
}

function readAsciiCString(buffer: Buffer, start: number, end: number): string {
  const slice = buffer.subarray(start, end)
  const zero = slice.indexOf(0)
  return (zero === -1 ? slice : slice.subarray(0, zero)).toString('utf8')
}

function verifyHeaderChecksum(header: Buffer): boolean {
  const rawChecksum = readAsciiCString(header, 148, 156).trim()
  if (rawChecksum === '' || !/^[0-7]+$/u.test(rawChecksum)) return false
  const expected = Number.parseInt(rawChecksum, 8)
  let unsignedSum = 0
  let signedSum = 0
  for (let i = 0; i < TAR_BLOCK_SIZE; i++) {
    const byte = i >= 148 && i < 156 ? 0x20 : (header[i] as number)
    unsignedSum += byte
    signedSum += byte >= 128 ? byte - 256 : byte
  }
  return expected === unsignedSum || expected === signedSum
}

function parseTarSize(header: Buffer): number {
  const first = header[124] as number
  if ((first & 0x80) !== 0) {
    // GNU base-256 encoding; reject negative sizes.
    if ((first & 0x40) !== 0) {
      throw new ArchiveInspectionError('invalid_archive', '归档条目大小无效（不支持负数长度）。')
    }
    let value = 0
    for (let i = 124; i < 136; i++) {
      const byte = i === 124 ? (header[i] as number) & 0x7f : (header[i] as number)
      value = value * 256 + byte
      if (!Number.isSafeInteger(value)) {
        throw new ArchiveInspectionError('payload_too_large', '归档条目大小超出安全整数范围。')
      }
    }
    return value
  }
  const raw = readAsciiCString(header, 124, 136).trim()
  if (raw === '') return 0
  if (!/^[0-7]+$/u.test(raw)) {
    throw new ArchiveInspectionError('invalid_archive', '归档条目大小字段无效。')
  }
  const size = Number.parseInt(raw, 8)
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new ArchiveInspectionError('payload_too_large', '归档条目大小超出安全范围。')
  }
  return size
}

function parsePaxRecords(data: Buffer): Map<string, string> {
  if (data.length === 0) {
    throw new ArchiveInspectionError('unsafe_archive', 'PAX 扩展头内容为空。')
  }
  const records = new Map<string, string>()
  let offset = 0
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset)
    if (space === -1) {
      throw new ArchiveInspectionError('unsafe_archive', 'PAX 扩展头格式无效（缺少长度分隔空格）。')
    }
    const lengthText = data.subarray(offset, space).toString('ascii')
    if (!/^[1-9]\d*$/u.test(lengthText)) {
      throw new ArchiveInspectionError('unsafe_archive', 'PAX 扩展头记录长度无效。')
    }
    const recordLength = Number(lengthText)
    const end = offset + recordLength
    const minLength = (space - offset) + 3
    if (!Number.isSafeInteger(recordLength) || recordLength < minLength || end > data.length) {
      throw new ArchiveInspectionError('unsafe_archive', 'PAX 扩展头长度越界或截断。')
    }
    if (data[end - 1] !== 0x0a) {
      throw new ArchiveInspectionError('unsafe_archive', 'PAX 扩展头记录缺少尾随换行符。')
    }
    const line = data.subarray(space + 1, end - 1).toString('utf8')
    const eq = line.indexOf('=')
    if (eq <= 0) {
      throw new ArchiveInspectionError('unsafe_archive', 'PAX 扩展头记录缺少等号或键名为空。')
    }
    const key = line.slice(0, eq)
    const value = line.slice(eq + 1)
    const keyLower = key.toLowerCase()
    if (keyLower.startsWith('gnu.sparse.') || keyLower === 'gnu.sparse' || keyLower.includes('.sparse.')) {
      throw new ArchiveInspectionError('unsafe_archive', '归档包含禁止的 PAX 稀疏文件扩展头（GNU.sparse.*），已拒绝')
    }
    if (records.has(key)) {
      throw new ArchiveInspectionError('unsafe_archive', 'PAX 扩展头包含重复键：' + key)
    }
    records.set(key, value)
    offset = end
  }
  return records
}

function recordEntryPath(
  normalized: string,
  type: 'file' | 'directory',
  seenPaths: Set<string>,
  seenPathsLower: Set<string>,
  filePaths: Set<string>,
  dirPaths: Set<string>,
): void {
  const lower = normalized.toLowerCase()
  if (seenPaths.has(normalized)) {
    throw new ArchiveInspectionError('unsafe_archive', '归档包含重复路径：' + normalized)
  }
  if (seenPathsLower.has(lower)) {
    throw new ArchiveInspectionError('unsafe_archive', '归档包含大小写冲突路径：' + normalized)
  }
  const segments = lower.split('/')
  let prefix = ''
  for (let i = 0; i < segments.length - 1; i++) {
    prefix = prefix === '' ? (segments[i] as string) : prefix + '/' + (segments[i] as string)
    if (filePaths.has(prefix)) {
      throw new ArchiveInspectionError('unsafe_archive', '归档包含文件与目录冲突路径：' + normalized)
    }
    dirPaths.add(prefix)
  }
  if (type === 'file' && dirPaths.has(lower)) {
    throw new ArchiveInspectionError('unsafe_archive', '归档包含文件与目录冲突路径：' + normalized)
  }
  seenPaths.add(normalized)
  seenPathsLower.add(lower)
  if (type === 'file') filePaths.add(lower)
  else dirPaths.add(lower)
}

/**
 * Stream a `.tgz` or `.tar.gz` file through SHA-256/SHA-1/SHA-512 hashing, zlib gunzip, and a
 * bounded POSIX/USTAR/PAX/GNU LongLink tar parser without buffering the whole archive in memory.
 * @param filePath - Local filesystem path to the compressed archive.
 * @param limits - Optional size and entry count limits.
 * @param onEntry - Callback invoked once per safe file or directory entry.
 * @returns Digest and size statistics for the archive.
 */
export async function streamTarEntries(
  filePath: string,
  limits: ArchiveStreamLimits,
  onEntry: (entry: TarEntryInfo, controls: TarStreamControls) => TarEntryReceiver | void,
): Promise<ArchiveDigests> {
  const maxCompressedBytes = limits.maxCompressedBytes ?? PLUGIN_MAX_COMPRESSED_BYTES
  const maxUnpackedBytes = limits.maxUnpackedBytes ?? PLUGIN_MAX_UNPACKED_BYTES
  const maxEntryBytes = limits.maxEntryBytes ?? PLUGIN_MAX_ENTRY_BYTES
  const maxEntries = limits.maxEntries ?? PLUGIN_MAX_ENTRIES

  const fileStat = await lstat(filePath)
  if (!fileStat.isFile()) {
    throw new ArchiveInspectionError('invalid_archive', '归档文件不是普通文件。')
  }
  if (fileStat.size > maxCompressedBytes) {
    throw new ArchiveInspectionError('payload_too_large', '压缩包大小超过 512 MiB 上限。')
  }

  const sha256Hash = createHash('sha256')
  const sha1Hash = createHash('sha1')
  const sha512Hash = createHash('sha512')

  let compressedBytes = 0
  let unpackedBytes = 0
  let entryCount = 0

  const seenPaths = new Set<string>()
  const seenPathsLower = new Set<string>()
  const filePaths = new Set<string>()
  const dirPaths = new Set<string>()

  let state: 'header' | 'body' | 'padding' | 'eof' = 'header'
  let remainder = Buffer.alloc(0)
  let remainingBytes = 0
  let currentKind: 'entry' | 'pax-x' | 'pax-g' | 'gnu-l' | 'gnu-k' = 'entry'
  let currentReceiver: TarEntryReceiver | undefined
  let metaChunks: Buffer[] = []
  let metaBytes = 0
  let paxGlobal = new Map<string, string>()
  let paxNext: Map<string, string> | undefined
  let gnuLongName: string | undefined
  let gnuLongLink: string | undefined
  let zeroBlockCount = 0
  let pauseDepth = 0
  let gunzipWaitingDrain = false
  const readStream = createReadStream(filePath, { highWaterMark: 128 * 1024 })
  const gunzip = createGunzip({ chunkSize: 64 * 1024 })
  let settledRef = false
  const streamControls: TarStreamControls = {
    pause: () => {
      pauseDepth += 1
      if (pauseDepth === 1 && !settledRef) {
        gunzip.pause()
        readStream.pause()
      }
    },
    resume: () => {
      if (pauseDepth === 0) return
      pauseDepth -= 1
      if (pauseDepth === 0 && !settledRef) {
        gunzip.resume()
        if (!gunzipWaitingDrain) readStream.resume()
      }
    },
  }

  const processBlock = (block: Buffer): void => {
    if (state === 'eof') {
      if (!isAllZeroBlock(block)) {
        throw new ArchiveInspectionError('invalid_archive', '归档结束标记后存在多余数据。')
      }
      return
    }
    if (isAllZeroBlock(block)) {
      zeroBlockCount += 1
      if (zeroBlockCount >= 2) {
        state = 'eof'
      }
      return
    }
    zeroBlockCount = 0
    if (!verifyHeaderChecksum(block)) {
      throw new ArchiveInspectionError('invalid_archive', '归档 tar 头校验和无效。')
    }
    const typeByte = block[156] as number
    const typeFlag = typeByte === 0 ? '0' : String.fromCharCode(typeByte)
    const rawSize = parseTarSize(block)

    if (typeFlag === 'x' || typeFlag === 'g') {
      if (rawSize === 0) {
        throw new ArchiveInspectionError('unsafe_archive', '归档禁止包含长度为 0 的 PAX 扩展头。')
      }
      if (rawSize > MAX_PAX_BYTES) {
        throw new ArchiveInspectionError('payload_too_large', 'PAX 扩展头大小超出限制。')
      }
      if (typeFlag === 'x' && paxNext !== undefined) {
        throw new ArchiveInspectionError('unsafe_archive', '归档包含连续重复的 PAX x 扩展头。')
      }
      currentKind = typeFlag === 'x' ? 'pax-x' : 'pax-g'
      remainingBytes = rawSize
      metaChunks = []
      metaBytes = 0
      state = 'body'
      return
    }

    if (typeFlag === 'L' || typeFlag === 'K') {
      if (rawSize === 0) {
        throw new ArchiveInspectionError('unsafe_archive', '归档禁止包含长度为 0 的 GNU 扩展头。')
      }
      if (rawSize > MAX_LONG_LINK_BYTES) {
        throw new ArchiveInspectionError('payload_too_large', 'GNU 长路径头大小超出限制。')
      }
      if (typeFlag === 'L' && gnuLongName !== undefined) {
        throw new ArchiveInspectionError('unsafe_archive', '归档包含连续重复的 GNU L 扩展头。')
      }
      if (typeFlag === 'K' && gnuLongLink !== undefined) {
        throw new ArchiveInspectionError('unsafe_archive', '归档包含连续重复的 GNU K 扩展头。')
      }
      if (paxNext !== undefined && (paxNext.has('path') || paxNext.has('linkpath'))) {
        throw new ArchiveInspectionError('unsafe_archive', '归档禁止同时混用 PAX x 路径头与 GNU L/K 扩展头。')
      }
      currentKind = typeFlag === 'L' ? 'gnu-l' : 'gnu-k'
      remainingBytes = rawSize
      metaChunks = []
      metaBytes = 0
      state = 'body'
      return
    }

    if (typeFlag === '1' || typeFlag === '2') {
      throw new ArchiveInspectionError('unsafe_archive', '归档禁止包含符号链接或硬链接。')
    }
    if (typeFlag === '3' || typeFlag === '4' || typeFlag === '6') {
      throw new ArchiveInspectionError('unsafe_archive', '归档禁止包含设备文件或 FIFO 条目。')
    }
    if (typeFlag !== '0' && typeFlag !== '5') {
      throw new ArchiveInspectionError('unsafe_archive', '归档包含不支持的条目类型：' + typeFlag)
    }

    const activePax = paxNext
    paxNext = undefined
    const effectiveLongName = gnuLongName
    gnuLongName = undefined
    gnuLongLink = undefined

    const magic = block.subarray(257, 263).toString('latin1')
    const version = block.subarray(263, 265).toString('latin1')
    const isPosixUstar = magic === 'ustar\0' && version === '00'
    const prefixSlice = block.subarray(345, 500)
    if (!isPosixUstar && !isAllZeroBlock(prefixSlice)) {
      throw new ArchiveInspectionError('unsafe_archive', '非标准 POSIX ustar tar 头携带了非零 prefix 区域。')
    }
    const prefix = isPosixUstar ? readAsciiCString(block, 345, 500) : ''
    const baseName = readAsciiCString(block, 0, 100)
    const fallbackName = prefix !== '' ? prefix + '/' + baseName : baseName
    const rawName = activePax?.get('path') ?? effectiveLongName ?? fallbackName

    let size = rawSize
    const paxSizeText = activePax?.get('size') ?? paxGlobal.get('size')
    if (paxSizeText !== undefined) {
      if (!/^\d+$/u.test(paxSizeText)) {
        throw new ArchiveInspectionError('invalid_archive', 'PAX 大小字段无效。')
      }
      size = Number(paxSizeText)
      if (!Number.isSafeInteger(size) || size < 0) {
        throw new ArchiveInspectionError('payload_too_large', 'PAX 文件大小超出安全范围。')
      }
    }

    if (size > maxEntryBytes) {
      throw new ArchiveInspectionError('payload_too_large', '归档单文件解压大小超过限制。')
    }

    const entryType: 'file' | 'directory' = typeFlag === '5' ? 'directory' : 'file'
    if (entryType === 'directory' && size !== 0) {
      throw new ArchiveInspectionError('invalid_archive', '目录条目不能携带文件数据。')
    }
    if (rawName === './' || rawName === '.') {
      if (entryType !== 'directory' || size !== 0) {
        throw new ArchiveInspectionError('unsafe_archive', 'Disallowed root file entry in archive')
      }
      return
    }
    const normalized = normalizeSafeRelativePath(rawName)
    if (normalized === undefined) {
      throw new ArchiveInspectionError('unsafe_archive', '归档包含不安全路径。')
    }

    entryCount += 1
    if (entryCount > maxEntries) {
      throw new ArchiveInspectionError('payload_too_large', '归档条目数量超过 10000 上限。')
    }
    recordEntryPath(normalized, entryType, seenPaths, seenPathsLower, filePaths, dirPaths)

    const receiver = onEntry({ name: normalized, type: entryType, size }, streamControls) ?? undefined
    if (size === 0) {
      receiver?.onEnd?.()
      state = 'header'
      return
    }
    currentKind = 'entry'
    currentReceiver = receiver
    remainingBytes = size
    state = 'body'
  }

  let bodyBytesRead = 0
  const enterPaddingOrHeader = (): void => {
    const mod = bodyBytesRead % TAR_BLOCK_SIZE
    const pad = mod === 0 ? 0 : TAR_BLOCK_SIZE - mod
    bodyBytesRead = 0
    if (pad > 0) {
      remainingBytes = pad
      state = 'padding'
    } else {
      state = 'header'
    }
  }

  const feedUnpacked = (chunk: Buffer): void => {
    unpackedBytes += chunk.length
    if (unpackedBytes > maxUnpackedBytes) {
      throw new ArchiveInspectionError('payload_too_large', '归档总解压大小超过 768 MiB 上限。')
    }

    const input = remainder.length === 0 ? chunk : Buffer.concat([remainder, chunk])
    remainder = Buffer.alloc(0)
    let offset = 0

    while (offset < input.length) {
      if (state === 'header' || state === 'eof') {
        if (input.length - offset < TAR_BLOCK_SIZE) {
          remainder = Buffer.from(input.subarray(offset))
          break
        }
        const block = input.subarray(offset, offset + TAR_BLOCK_SIZE)
        offset += TAR_BLOCK_SIZE
        const prevState = state
        processBlock(block)
        if (prevState === 'eof') continue
      } else if (state === 'body') {
        const take = Math.min(remainingBytes, input.length - offset)
        const slice = input.subarray(offset, offset + take)
        offset += take
        remainingBytes -= take
        bodyBytesRead += take

        if (currentKind === 'entry') {
          currentReceiver?.onChunk?.(slice)
        } else {
          metaBytes += slice.length
          if (((currentKind === 'gnu-l' || currentKind === 'gnu-k') && metaBytes > MAX_LONG_LINK_BYTES) || metaBytes > MAX_PAX_BYTES) {
            throw new ArchiveInspectionError('payload_too_large', '归档扩展头大小超出限制。')
          }
          metaChunks.push(Buffer.from(slice))
        }

        if (remainingBytes === 0) {
          if (currentKind === 'entry') {
            currentReceiver?.onEnd?.()
            currentReceiver = undefined
          } else {
            const payload = Buffer.concat(metaChunks)
            metaChunks = []
            metaBytes = 0
            if (currentKind === 'pax-x') {
              const nextPax = parsePaxRecords(payload)
              if ((gnuLongName !== undefined || gnuLongLink !== undefined)
                  && (nextPax.has('path') || nextPax.has('linkpath'))) {
                throw new ArchiveInspectionError('unsafe_archive', '归档禁止同时混用 PAX x 路径头与 GNU L/K 扩展头。')
              }
              paxNext = nextPax
            } else if (currentKind === 'pax-g') {
              const nextGlobal = parsePaxRecords(payload)
              if (nextGlobal.has('path') || nextGlobal.has('linkpath')) {
                throw new ArchiveInspectionError('unsafe_archive', '全局 PAX g 扩展头禁止包含 path 或 linkpath。')
              }
              for (const [key, value] of nextGlobal) {
                const existing = paxGlobal.get(key)
                if (existing !== undefined && existing !== value) {
                  throw new ArchiveInspectionError('unsafe_archive', '全局 PAX g 扩展头存在冲突键：' + key)
                }
              }
              paxGlobal = new Map([...paxGlobal, ...nextGlobal])
            } else if (currentKind === 'gnu-l') {
              const text = payload.toString('utf8').replace(/\0+$/u, '')
              gnuLongName = text
            } else {
              const text = payload.toString('utf8').replace(/\0+$/u, '')
              gnuLongLink = text
            }
          }
          enterPaddingOrHeader()
        }
      } else {
        const take = Math.min(remainingBytes, input.length - offset)
        offset += take
        remainingBytes -= take
        if (remainingBytes === 0) {
          state = 'header'
        }
      }
    }
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false
    const fail = (error: unknown): void => {
      if (settled) return
      settled = true
      settledRef = true
      readStream.destroy()
      gunzip.destroy()
      if (error instanceof ArchiveInspectionError) {
        reject(error)
      } else {
        reject(new ArchiveInspectionError('invalid_archive', '归档不是有效的 gzip/tar 文件。'))
      }
    }

    readStream.on('error', fail)
    gunzip.on('error', fail)

    readStream.on('data', (chunk: string | Buffer) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      compressedBytes += buf.length
      if (compressedBytes > maxCompressedBytes) {
        fail(new ArchiveInspectionError('payload_too_large', '压缩包大小超过 512 MiB 上限。'))
        return
      }
      sha256Hash.update(buf)
      sha1Hash.update(buf)
      sha512Hash.update(buf)
      if (!gunzip.write(buf)) {
        if (!gunzipWaitingDrain) {
          gunzipWaitingDrain = true
          readStream.pause()
          gunzip.once('drain', () => {
            gunzipWaitingDrain = false
            if (!settled && pauseDepth === 0) readStream.resume()
          })
        } else {
          readStream.pause()
        }
      }
    })

    readStream.on('end', () => {
      if (!settled) gunzip.end()
    })

    gunzip.on('data', (chunk: string | Buffer) => {
      if (settled) return
      try {
        feedUnpacked(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      } catch (error) {
        fail(error)
      }
    })

    gunzip.on('end', () => {
      if (settled) return
      if (state !== 'header' && state !== 'eof') {
        fail(new ArchiveInspectionError('invalid_archive', '归档数据意外截断。'))
        return
      }
      if (remainder.length > 0) {
        fail(new ArchiveInspectionError('invalid_archive', '归档长度未按 512 字节对齐。'))
        return
      }
      if (paxNext !== undefined || gnuLongName !== undefined || gnuLongLink !== undefined) {
        fail(new ArchiveInspectionError('unsafe_archive', '归档末尾存在未消费的扩展头。'))
        return
      }
      if (entryCount === 0) {
        fail(new ArchiveInspectionError('invalid_archive', '归档为空，未包含任何文件。'))
        return
      }
      settled = true
      settledRef = true
      resolve()
    })
  })

  return {
    compressedBytes,
    unpackedBytes,
    fileCount: entryCount,
    sha256: sha256Hash.digest('hex'),
    shasum: sha1Hash.digest('hex'),
    integrity: 'sha512-' + sha512Hash.digest('base64'),
  }
}

/**
 * Strip external `http(s)://`, protocol-relative `//`, and WHATWG backslash-protocol image references
 * from Markdown README text while keeping relative package asset paths, inline `data:image/` URLs,
 * and normal reference links intact.
 * Delegates to the shared `mdast-util-from-markdown` + `gfm` sanitizer in `@deepseek-ai/dsh-plugin-market-index`.
 * @param markdown - Raw README or detail Markdown content.
 * @returns Sanitized Markdown text with external images replaced by their escaped alt text (or removed).
 */
export function sanitizeExternalMarkdownImages(markdown: string): string {
  return sanitizeSharedExternalMarkdownImages(markdown)
}

function collectReferencedImagePaths(readmeRelPath: string, content: string): string[] {
  const refs = new Set<string>()
  const baseDir = posix.dirname(readmeRelPath)
  const candidates: string[] = []

  const markdownImagePattern = /!\[[^\]]*\]\(\s*(?:<([^>]+)>|([^\s")]+))(?:\s+["'][^"']*["'])?\s*\)/gu
  for (const match of content.matchAll(markdownImagePattern)) {
    const target = match[1] ?? match[2]
    if (target !== undefined) candidates.push(target)
  }

  const htmlImagePattern = /<img\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/giu
  for (const match of content.matchAll(htmlImagePattern)) {
    const target = match[1] ?? match[2] ?? match[3]
    if (target !== undefined) candidates.push(target)
  }

  for (const raw of candidates) {
    const trimmed = raw.trim()
    if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('//')
        || /^(?:https?:|data:|mailto:|file:|javascript:)/iu.test(trimmed)) {
      continue
    }
    const clean = trimmed.split('#', 1)[0]?.split('?', 1)[0] ?? ''
    if (clean === '') continue
    let decoded: string
    try {
      decoded = decodeURIComponent(clean)
    } catch {
      continue
    }
    if (decoded.startsWith('/') || decoded.includes('\\') || CONTROL_CHAR_PATTERN.test(decoded)) continue
    const joined = baseDir === '.' ? posix.normalize(decoded) : posix.normalize(posix.join(baseDir, decoded))
    const normalized = normalizeSafeRelativePath(joined)
    if (normalized === undefined) continue
    if (imageMimeForPath(normalized) === undefined) continue
    refs.add(normalized)
  }
  return [...refs]
}

function pickDefaultReadme(files: Readonly<Record<string, string>>): string | null {
  const keys = Object.keys(files).filter(name => /^readme(?:\.[^/]+)?\.md$/iu.test(name))
  if (keys.length === 0) return null
  const preferred = ['readme.zh-cn.md', 'readme.zh.md', 'readme.md', 'readme.en.md']
  for (const target of preferred) {
    const matched = keys.find(key => key.toLowerCase() === target)
    if (matched !== undefined) return matched
  }
  return keys.sort((a, b) => a.localeCompare(b))[0] ?? null
}

function stringMap(raw: unknown): Record<string, string> {
  if (!isPlainRecord(raw)) return {}
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string') result[key] = value
  }
  return result
}

/**
 * Inspect an npm plugin or dependency `.tgz` tarball using a streaming pipeline.
 * Validates containment under `package/`, manifest name/version, blocks `preinstall`/`install`/`postinstall`,
 * and extracts README, locale JSON files, and safely referenced relative images.
 * @param filePath - Local path to the `.tgz` file.
 * @param limits - Optional streaming size and entry limits.
 * @returns Validated npm package inspection result.
 */
export async function inspectNpmTarballFile(
  filePath: string,
  limits: ArchiveStreamLimits = {},
): Promise<NpmTarballInspection> {
  let manifestBuffer: Buffer | undefined
  const readmeBuffers = new Map<string, Buffer>()
  const localeBuffers = new Map<string, Buffer>()
  const candidateMarkdownBuffers = new Map<string, Buffer>()
  let requiredDetailFiles = 0
  let requiredDetailBytes = 0
  let candidateMarkdownFiles = 0
  let candidateMarkdownBytes = 0
  const candidateAssets = new Map<string, Buffer>()
  let candidateAssetsTotal = 0

  const evictCandidatesForRequired = (neededBytes: number): void => {
    const targetFiles = requiredDetailFiles + 1
    const targetBytes = requiredDetailBytes + neededBytes
    if (targetFiles > MAX_DETAIL_TEXT_FILES || targetBytes > MAX_DETAIL_TEXT_TOTAL_BYTES) {
      throw new ArchiveInspectionError('unsafe_archive', 'Detail text files exceed total size limit')
    }
    for (const [key, buf] of candidateMarkdownBuffers) {
      if (targetFiles + candidateMarkdownFiles <= MAX_DETAIL_TEXT_FILES
          && targetBytes + candidateMarkdownBytes <= MAX_DETAIL_TEXT_TOTAL_BYTES) {
        break
      }
      candidateMarkdownBuffers.delete(key)
      candidateMarkdownFiles -= 1
      candidateMarkdownBytes -= buf.length
    }
  }

  const digests = await streamTarEntries(filePath, limits, (entry) => {
    const segments = entry.name.split('/')
    if (segments[0] !== 'package') {
      throw new ArchiveInspectionError('unsafe_archive', 'npm 包的所有条目必须位于 package/ 目录下。')
    }
    if (entry.type !== 'file') return
    const rel = segments.slice(1).join('/')
    if (rel === '') return

    if (rel.toLowerCase() === 'binding.gyp') {
      throw new ArchiveInspectionError(
        'unsafe_archive',
        '归档包含隐式原生构建文件 binding.gyp（视同禁止生命周期脚本 install），已拒绝',
        ['install'],
      )
    }

    if (rel === 'package.json') {
      if (entry.size > PLUGIN_MAX_MANIFEST_BYTES) {
        throw new ArchiveInspectionError('payload_too_large', 'package/package.json 超过 512 KiB 上限。')
      }
      const chunks: Buffer[] = []
      return {
        onChunk: (chunk) => { chunks.push(Buffer.from(chunk)) },
        onEnd: () => { manifestBuffer = Buffer.concat(chunks) },
      }
    }

    if (/^readme(?:\.[^/]+)?\.md$/iu.test(rel)) {
      if (entry.size > PLUGIN_MAX_README_BYTES) return
      evictCandidatesForRequired(entry.size)
      requiredDetailFiles += 1
      requiredDetailBytes += entry.size
      const chunks: Buffer[] = []
      return {
        onChunk: (chunk) => { chunks.push(Buffer.from(chunk)) },
        onEnd: () => { readmeBuffers.set(rel, Buffer.concat(chunks)) },
      }
    }

    if (/^locale\/[^/]+\.json$/iu.test(rel)) {
      if (entry.size > PLUGIN_MAX_LOCALE_BYTES) return
      evictCandidatesForRequired(entry.size)
      requiredDetailFiles += 1
      requiredDetailBytes += entry.size
      const chunks: Buffer[] = []
      return {
        onChunk: (chunk) => { chunks.push(Buffer.from(chunk)) },
        onEnd: () => { localeBuffers.set(rel, Buffer.concat(chunks)) },
      }
    }

    if (/\.(?:md|markdown)$/iu.test(rel)
        && !/(?:^|\/)node_modules\//iu.test(rel)
        && entry.size <= PLUGIN_MAX_README_BYTES
        && requiredDetailFiles + candidateMarkdownFiles + 1 <= MAX_DETAIL_TEXT_FILES
        && requiredDetailBytes + candidateMarkdownBytes + entry.size <= MAX_DETAIL_TEXT_TOTAL_BYTES) {
      candidateMarkdownFiles += 1
      candidateMarkdownBytes += entry.size
      const chunks: Buffer[] = []
      return {
        onChunk: (chunk) => { chunks.push(Buffer.from(chunk)) },
        onEnd: () => { candidateMarkdownBuffers.set(rel, Buffer.concat(chunks)) },
      }
    }

    if (imageMimeForPath(rel) !== undefined && entry.size <= PLUGIN_MAX_ASSET_BYTES
        && candidateAssetsTotal + entry.size <= PLUGIN_MAX_TOTAL_ASSETS_BYTES) {
      const chunks: Buffer[] = []
      return {
        onChunk: (chunk) => { chunks.push(Buffer.from(chunk)) },
        onEnd: () => {
          const data = Buffer.concat(chunks)
          candidateAssetsTotal += data.length
          candidateAssets.set(rel, data)
        },
      }
    }
  })

  if (manifestBuffer === undefined) {
    throw new ArchiveInspectionError('invalid_archive', '归档缺少 package/package.json。')
  }
  const packageJsonRaw = new TextDecoder('utf-8', { fatal: true }).decode(manifestBuffer)
  let parsedManifest: unknown
  try {
    parsedManifest = JSON.parse(packageJsonRaw)
  } catch {
    throw new ArchiveInspectionError('invalid_archive', 'package/package.json 不是有效的 JSON。')
  }
  if (!isPlainRecord(parsedManifest)) {
    throw new ArchiveInspectionError('invalid_archive', 'package/package.json 必须是 JSON 对象。')
  }
  const name = parsedManifest['name']
  const version = parsedManifest['version']
  if (!isValidNpmPackageName(name)) {
    throw new ArchiveInspectionError('invalid_archive', 'package.json 中的包名无效或超过 214 字符。')
  }
  if (typeof version !== 'string' || version.length > 128 || semver.valid(version) !== version) {
    throw new ArchiveInspectionError('invalid_archive', 'package.json 中的 version 不是有效的 SemVer 版本号。')
  }

  const scripts = parsedManifest['scripts']
  if (isPlainRecord(scripts)) {
    const blocked = BLOCKED_LIFECYCLE_SCRIPTS.filter((scriptName) => {
      const cmd = scripts[scriptName]
      return typeof cmd === 'string' && cmd.trim() !== ''
    })
    if (blocked.length > 0) {
      throw new ArchiveInspectionError(
        'unsafe_archive',
        '包中包含禁止的安装期生命周期脚本：' + blocked.join(', '),
        blocked,
      )
    }
  }

  const files: Record<string, string> = {}
  const markdownTexts = new Map<string, string>()
  const decoder = new TextDecoder('utf-8', { fatal: false })
  for (const [rel, buf] of readmeBuffers) {
    const text = decoder.decode(buf)
    files[rel] = sanitizeExternalMarkdownImages(text)
    markdownTexts.set(rel, text)
  }

  const candidateMdLower = new Map<string, string>()
  for (const rel of candidateMarkdownBuffers.keys()) {
    candidateMdLower.set(rel.toLowerCase(), rel)
  }
  for (const [rel, buf] of localeBuffers) {
    const text = decoder.decode(buf)
    files[rel] = text
    try {
      const parsedLocale: unknown = JSON.parse(text)
      if (!isPlainRecord(parsedLocale)) continue
      const meta = parsedLocale['meta']
      if (!isPlainRecord(meta) || typeof meta['detail'] !== 'string') continue
      const normalizedDetail = normalizeSafeRelativePath(meta['detail'].trim())
      if (normalizedDetail === undefined || !/\.(?:md|markdown)$/iu.test(normalizedDetail)) continue
      if (Object.hasOwn(files, normalizedDetail)) continue
      const actualKey = candidateMarkdownBuffers.has(normalizedDetail)
        ? normalizedDetail
        : candidateMdLower.get(normalizedDetail.toLowerCase())
      if (actualKey === undefined) continue
      const detailBuf = candidateMarkdownBuffers.get(actualKey)
      if (detailBuf === undefined) continue
      const detailText = decoder.decode(detailBuf)
      files[actualKey] = sanitizeExternalMarkdownImages(detailText)
      markdownTexts.set(actualKey, detailText)
    } catch {
      // Malformed locale JSON is preserved as-is for caller diagnostics.
    }
  }

  const candidateLower = new Map<string, string>()
  for (const rel of candidateAssets.keys()) {
    candidateLower.set(rel.toLowerCase(), rel)
  }
  const assets = new Map<string, Buffer>()
  let totalAssetBytes = 0
  for (const [rel, text] of markdownTexts) {
    for (const ref of collectReferencedImagePaths(rel, text)) {
      const actualKey = candidateAssets.has(ref) ? ref : candidateLower.get(ref.toLowerCase())
      if (actualKey === undefined || assets.has(actualKey)) continue
      const data = candidateAssets.get(actualKey)
      if (data === undefined || data.length > PLUGIN_MAX_ASSET_BYTES) continue
      if (totalAssetBytes + data.length > PLUGIN_MAX_TOTAL_ASSETS_BYTES) break
      totalAssetBytes += data.length
      assets.set(actualKey, data)
    }
  }

  const engines = parsedManifest['engines']
  const enginesDsh = isPlainRecord(engines) && typeof engines['dsh'] === 'string' && engines['dsh'].trim() !== ''
    ? engines['dsh'].trim()
    : null
  const enginesNode = isPlainRecord(engines) && typeof engines['node'] === 'string' && engines['node'].trim() !== ''
    ? engines['node'].trim()
    : null

  return {
    ...digests,
    name,
    version,
    manifest: parsedManifest,
    packageJsonRaw,
    dependencies: stringMap(parsedManifest['dependencies']),
    peerDependencies: stringMap(parsedManifest['peerDependencies']),
    enginesDsh,
    enginesNode,
    detail: {
      files,
      defaultReadme: pickDefaultReadme(files),
      assets,
    },
  }
}

function optionalTextField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key]
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function parseFrontmatter(markdown: string): Record<string, unknown> | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(markdown)
  if (match === null) return undefined
  let loaded: unknown
  try {
    loaded = yaml.load(match[1] as string, { schema: yaml.FAILSAFE_SCHEMA })
  } catch {
    throw new ArchiveInspectionError('invalid_archive', 'SKILL.md 的 YAML frontmatter 语法无效。')
  }
  return isPlainRecord(loaded) ? loaded : undefined
}

/**
 * Inspect a standalone Skill `.tar.gz` archive using a streaming pipeline.
 * Supports both legacy `warehouse.skill.v1` archives containing `skill.json` and pure `SKILL.md` archives.
 * @param filePath - Local path to the `.tar.gz` file.
 * @param limits - Optional streaming size and entry limits.
 * @returns Validated skill metadata and archive digests.
 */
export async function inspectSkillArchiveFile(
  filePath: string,
  limits: ArchiveStreamLimits = {},
): Promise<SkillArchiveInspection> {
  let rootDir: string | undefined
  let skillMdBuffer: Buffer | undefined
  let skillJsonBuffer: Buffer | undefined

  const digests = await streamTarEntries(filePath, limits, (entry) => {
    const segments = entry.name.split('/')
    const top = segments[0] as string
    if (rootDir === undefined) {
      if (!isValidSkillSlug(top)) {
        throw new ArchiveInspectionError('invalid_archive', 'Skill 顶级目录名无效（须匹配小写字母、数字与连字符）。')
      }
      rootDir = top
    } else if (top !== rootDir) {
      throw new ArchiveInspectionError('unsafe_archive', 'Skill 归档必须包含唯一顶级目录。')
    }
    if (segments.length === 1 && entry.type !== 'directory') {
      throw new ArchiveInspectionError('unsafe_archive', 'Skill 归档顶级条目必须是目录。')
    }
    if (entry.type !== 'file' || segments.length !== 2) return
    const filename = segments[1] as string
    if (filename === 'SKILL.md') {
      if (entry.size > SKILL_MAX_FILE_BYTES) {
        throw new ArchiveInspectionError('payload_too_large', 'SKILL.md 大小超过 256 KiB 上限。')
      }
      const chunks: Buffer[] = []
      return {
        onChunk: (chunk) => { chunks.push(Buffer.from(chunk)) },
        onEnd: () => { skillMdBuffer = Buffer.concat(chunks) },
      }
    }
    if (filename === 'skill.json') {
      if (entry.size > SKILL_MAX_FILE_BYTES) {
        throw new ArchiveInspectionError('payload_too_large', 'skill.json 大小超过 256 KiB 上限。')
      }
      const chunks: Buffer[] = []
      return {
        onChunk: (chunk) => { chunks.push(Buffer.from(chunk)) },
        onEnd: () => { skillJsonBuffer = Buffer.concat(chunks) },
      }
    }
  })

  if (rootDir === undefined || skillMdBuffer === undefined) {
    throw new ArchiveInspectionError('invalid_archive', 'Skill 归档必须包含 <root>/SKILL.md。')
  }

  let skillMarkdown: string
  try {
    skillMarkdown = new TextDecoder('utf-8', { fatal: true }).decode(skillMdBuffer)
  } catch {
    throw new ArchiveInspectionError('invalid_archive', 'SKILL.md 必须是有效的 UTF-8 文本。')
  }

  const frontmatter = parseFrontmatter(skillMarkdown)
  const fmName = frontmatter === undefined ? null : optionalTextField(frontmatter, 'name')
  if (fmName !== null && fmName !== rootDir) {
    throw new ArchiveInspectionError('invalid_archive', 'SKILL.md 中的 name 与顶级目录名不一致。')
  }

  let legacyManifest: Record<string, unknown> | undefined
  if (skillJsonBuffer !== undefined) {
    try {
      const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(skillJsonBuffer))
      if (!isPlainRecord(parsed)) {
        throw new ArchiveInspectionError('invalid_archive', 'skill.json 必须是 JSON 对象。')
      }
      legacyManifest = parsed
    } catch (error) {
      if (error instanceof ArchiveInspectionError) throw error
      throw new ArchiveInspectionError('invalid_archive', 'skill.json 不是有效的 JSON。')
    }
    const manifestName = optionalTextField(legacyManifest, 'name')
    if (manifestName !== null && manifestName !== rootDir) {
      throw new ArchiveInspectionError('invalid_archive', 'skill.json 中的 name 与顶级目录名不一致。')
    }
  }

  const fmMeta = frontmatter !== undefined && isPlainRecord(frontmatter['metadata'])
    ? frontmatter['metadata']
    : undefined

  const rawVersion = (legacyManifest === undefined ? null : optionalTextField(legacyManifest, 'version'))
    ?? (frontmatter === undefined ? null : optionalTextField(frontmatter, 'version'))
    ?? (fmMeta === undefined ? null : optionalTextField(fmMeta, 'version'))
    ?? '1.0.0'
  const version = semver.valid(rawVersion) ?? '1.0.0'

  const fmDescription = frontmatter === undefined ? null : optionalTextField(frontmatter, 'description')
  const fmTitle = frontmatter === undefined ? null : optionalTextField(frontmatter, 'title')
  const legacyTitle = legacyManifest === undefined ? null : optionalTextField(legacyManifest, 'title')
  const legacyDescription = legacyManifest === undefined ? null : optionalTextField(legacyManifest, 'description')

  const rawTags = legacyManifest?.['tags'] ?? frontmatter?.['tags'] ?? fmMeta?.['tags']
  const tags: string[] = Array.isArray(rawTags)
    ? rawTags.filter((item): item is string => typeof item === 'string' && item.trim() !== '').map(item => item.trim())
    : []

  const rawArchs = legacyManifest?.['architectures'] ?? fmMeta?.['architectures']
  const architectures = Array.isArray(rawArchs)
    ? rawArchs.filter((item): item is string => item === 'amd64' || item === 'arm64')
    : []

  return {
    ...digests,
    skillName: rootDir,
    version,
    titleZh: legacyTitle ?? fmTitle ?? rootDir,
    titleEn: fmTitle ?? legacyTitle ?? rootDir,
    descriptionZh: legacyDescription ?? fmDescription,
    descriptionEn: fmDescription ?? legacyDescription,
    category: (legacyManifest === undefined ? null : optionalTextField(legacyManifest, 'category'))
      ?? (frontmatter === undefined ? null : optionalTextField(frontmatter, 'category'))
      ?? 'tools',
    tags,
    architectures: architectures.length > 0 ? [...new Set(architectures)] : ['amd64'],
    runtimeCondition: (legacyManifest === undefined ? null : optionalTextField(legacyManifest, 'runtimeCondition'))
      ?? (fmMeta === undefined ? null : optionalTextField(fmMeta, 'runtimeCondition'))
      ?? 'local',
    prerequisites: (legacyManifest === undefined ? null : optionalTextField(legacyManifest, 'prerequisites'))
      ?? (fmMeta === undefined ? null : optionalTextField(fmMeta, 'prerequisites')),
    license: (legacyManifest === undefined ? null : optionalTextField(legacyManifest, 'license'))
      ?? (frontmatter === undefined ? null : optionalTextField(frontmatter, 'license')),
    skillMarkdown,
  }
}
