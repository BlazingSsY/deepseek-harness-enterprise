#!/usr/bin/env node
/**
 * Prepare and verify the standard read-only `plugin-seed/` directory consumed
 * by the enterprise server's `PluginMarketService.syncSeedOnStartup()`.
 *
 * Output layout (aligned 1:1 with the server startup seed importer):
 *   plugin-seed/
 *     index.template.json               Curated plugin market catalog
 *     skills.json                       Standalone Skills catalog
 *     npm/<pkg>/<tarball>.tgz           Pure npm tarballs (or @scope/<pkg>/...)
 *     skills/packages/<sha256>.tar.gz   Standalone Skills archives (SHA-256 verified)
 *     SEED_MANIFEST.json                schema=1 manifest with counts + SHA-256/sizeBytes
 *
 * Usage:
 *   node deploy/enterprise-server/prepare-plugin-seed.mjs \
 *     --output /path/to/bundle/plugin-seed \
 *     [--warehouse-tar /path/to/harness-offline-warehouse-*.tar.gz] \
 *     [--warehouse-dir /path/to/unpacked-warehouse] \
 *     [--verify-only]
 *
 * When neither `--warehouse-tar` nor `--warehouse-dir` is given, the script
 * probes `DSH_PLUGIN_SEED_SOURCE`, `DSH_PLUGIN_WAREHOUSE_TAR`,
 * `DSH_PLUGIN_WAREHOUSE_DIR`, and generic relative candidate directories
 * without embedding any personal machine absolute paths.
 */

import { createHash } from 'node:crypto'
import { once } from 'node:events'
import {
  chmodSync,
  closeSync,
  cpSync,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createGunzip } from 'node:zlib'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '../..')

const FORBIDDEN_CA_KEY_PATTERN = /^(?:(?:.+\.)?ca\.key(?:\.pem)?|ca[-_]?key\.pem|ca_private\.key|(?:root|intermediate)[-_]?ca(?:[-_]?key\.pem|\.key(?:\.pem)?)|.+\.(?:p12|pfx|p8|jks))$/i
const SKILL_ARCHIVE_PATTERN = /^([0-9a-f]{64})\.tar\.gz$/i
const SAFE_TARBALL_NAME_PATTERN = /^[A-Za-z0-9@._-]+\.tgz$/
const SAFE_PKG_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/
const SAFE_SCOPE_SEGMENT_PATTERN = /^@[A-Za-z0-9._-]+$/
const MAX_CATALOG_JSON_BYTES = 64 * 1024 * 1024
const HASH_CHUNK_BYTES = 4 * 1024 * 1024
const TAR_BLOCK_BYTES = 512

const USAGE = `Usage:
  node deploy/enterprise-server/prepare-plugin-seed.mjs \\
    --output <dir> \\
    [--warehouse-tar <path>] \\
    [--warehouse-dir <path>] \\
    [--verify-only]

Options:
  --output <dir>          Required target plugin-seed directory (must be outside Git trees)
  --warehouse-tar <path>  Path to harness-offline-warehouse-*.tar.gz
  --warehouse-dir <path>  Path to unpacked plugin warehouse directory
  --verify-only           Verify existing --output against SEED_MANIFEST.json without writing
  --help                  Show this help message
`

/** Return true when a relative path matches a forbidden CA private key or PKCS#12/PFX container. */
export function isForbiddenSeedFile(relPath) {
  return FORBIDDEN_CA_KEY_PATTERN.test(basename(relPath))
}

function sha256FileSync(filePath) {
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES)
  const fd = openSync(filePath, 'r')
  try {
    let bytesRead = 0
    do {
      bytesRead = readSync(fd, buffer, 0, buffer.length, null)
      if (bytesRead > 0) hash.update(buffer.subarray(0, bytesRead))
    } while (bytesRead > 0)
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

function normalizePosix(relPath) {
  return relPath.replaceAll('\\', '/')
}

/** Reject absolute paths, drive letters, backslashes, NUL bytes, and `..` segments. */
function isSafeRelativePosixPath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) return false
  if (rawPath.includes('\0') || rawPath.includes('\\')) return false
  if (rawPath.startsWith('/') || /^[A-Za-z]:/.test(rawPath)) return false
  const parts = rawPath.split('/')
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') return false
  }
  return true
}

function stripLeadingDotSlash(rawPath) {
  let out = rawPath.replaceAll('\\', '/')
  while (out.startsWith('./')) out = out.slice(2)
  while (out.endsWith('/') && out.length > 1) out = out.slice(0, -1)
  return out
}

/**
 * Walk every existing path component from filesystem root to `targetPath` and
 * throw if any component is a symbolic link.
 */
export function assertNoSymlinkInAncestors(targetPath) {
  const resolved = resolve(targetPath)
  const root = parse(resolved).root
  const rest = resolved.slice(root.length)
  if (!rest) return resolved
  let current = root
  for (const part of rest.split(sep)) {
    if (!part) continue
    current = join(current, part)
    let info
    try {
      info = lstatSync(current)
    } catch (error) {
      if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        break
      }
      throw error
    }
    if (info.isSymbolicLink()) {
      throw new Error(`Symbolic link is not allowed in path: ${current}`)
    }
  }
  return resolved
}

function findDeepestExistingAncestor(targetPath) {
  let current = resolve(targetPath)
  while (!existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return current
}

function hasAncestorGitMarker(dirPath) {
  let current = resolve(dirPath)
  while (true) {
    if (existsSync(join(current, '.git'))) return current
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

/**
 * Refuse writing plugin seeds inside any Git working tree (checked on both
 * the requested path and the canonicalized deepest existing ancestor).
 */
export function assertNotInsideGitRepo(targetPath) {
  const resolved = resolve(targetPath)
  const directGit = hasAncestorGitMarker(resolved)
  if (directGit !== undefined) {
    throw new Error(`Refusing to write plugin-seed inside Git repository (${directGit}): ${resolved}`)
  }
  const existing = findDeepestExistingAncestor(resolved)
  const realExisting = existsSync(existing) ? realpathSync(existing) : existing
  const realGit = hasAncestorGitMarker(realExisting)
  if (realGit !== undefined) {
    throw new Error(`Refusing to write plugin-seed inside Git repository (${realGit}): ${resolved}`)
  }
  const repoReal = existsSync(REPO) ? realpathSync(REPO) : REPO
  const relToRepo = relative(repoReal, realExisting)
  if (relToRepo === '' || (!relToRepo.startsWith('..') && !isAbsolute(relToRepo))) {
    throw new Error(`Refusing to write plugin-seed inside source repository (${repoReal}): ${resolved}`)
  }
}

/**
 * Recursively list regular files under `root`, rejecting any symbolic link or
 * forbidden CA private key file.
 */
function listFilesRecursivelyChecked(root, prefix = '') {
  const out = []
  const dir = prefix === '' ? root : join(root, prefix)
  const entries = readdirSync(dir).sort()
  for (const entry of entries) {
    const rel = prefix === '' ? entry : `${prefix}/${entry}`
    const full = join(root, rel)
    const info = lstatSync(full)
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing plugin-seed: symbolic link not allowed: ${rel}`)
    }
    if (info.isDirectory()) {
      out.push(...listFilesRecursivelyChecked(root, rel))
    } else if (info.isFile()) {
      if (isForbiddenSeedFile(rel)) {
        throw new Error(`Refusing plugin-seed: forbidden CA private key file detected: ${rel}`)
      }
      out.push(rel)
    } else {
      throw new Error(`Refusing plugin-seed: unsupported special file entry: ${rel}`)
    }
  }
  return out
}

function isValidWarehouseDir(dirPath) {
  if (!existsSync(dirPath)) return false
  let info
  try {
    info = lstatSync(dirPath)
  } catch {
    return false
  }
  if (info.isSymbolicLink() || !info.isDirectory()) return false
  const required = [
    join(dirPath, 'market', 'index.template.json'),
    join(dirPath, 'market', 'skills.json'),
    join(dirPath, 'seed', 'registry-storage.tar.gz'),
    join(dirPath, 'skills', 'packages'),
  ]
  return required.every(p => existsSync(p))
}

function findWarehouseTarInDir(dirPath) {
  if (!existsSync(dirPath)) return undefined
  let entries
  try {
    entries = readdirSync(dirPath).sort().reverse()
  } catch {
    return undefined
  }
  const tarName = entries.find(name => /^harness-offline-warehouse-.*linux-amd64\.tar\.gz$/i.test(name))
  return tarName !== undefined ? join(dirPath, tarName) : undefined
}

/**
 * Safely auto-detect a warehouse directory or tarball from environment
 * variables and generic relative candidate paths.
 */
export function detectWarehouseSource(options = {}) {
  const cwd = options.cwd ?? process.cwd()
  const repoRoot = options.repoRoot ?? REPO

  const envSources = [
    ['DSH_PLUGIN_SEED_SOURCE', process.env.DSH_PLUGIN_SEED_SOURCE],
    ['DSH_PLUGIN_WAREHOUSE_TAR', process.env.DSH_PLUGIN_WAREHOUSE_TAR],
    ['DSH_PLUGIN_WAREHOUSE_DIR', process.env.DSH_PLUGIN_WAREHOUSE_DIR],
  ]
  for (const [envName, raw] of envSources) {
    const trimmed = raw?.trim()
    if (!trimmed) continue
    const candidate = resolve(trimmed)
    assertNoSymlinkInAncestors(candidate)
    if (!existsSync(candidate)) {
      throw new Error(`Environment variable ${envName} points to a missing path: ${candidate}`)
    }
    const info = lstatSync(candidate)
    if (info.isFile()) return { kind: 'warehouse-tar', path: candidate, sourceHint: `env:${envName}` }
    if (info.isDirectory() && isValidWarehouseDir(candidate)) {
      return { kind: 'warehouse-dir', path: candidate, sourceHint: `env:${envName}` }
    }
    throw new Error(`Environment variable ${envName} does not point to a valid warehouse tar or directory: ${candidate}`)
  }

  const candidateRoots = [
    resolve(cwd, 'plugin-warehouse'),
    resolve(cwd, 'warehouse'),
    resolve(repoRoot, '..', 'releases', 'plugins'),
  ]
  for (const root of candidateRoots) {
    if (!existsSync(root)) continue
    let info
    try {
      info = lstatSync(root)
    } catch {
      continue
    }
    if (info.isSymbolicLink() || !info.isDirectory()) continue
    if (isValidWarehouseDir(root)) {
      return { kind: 'warehouse-dir', path: root, sourceHint: 'auto-relative' }
    }
    let children
    try {
      children = readdirSync(root).sort()
    } catch {
      continue
    }
    for (const child of children) {
      const sub = join(root, child)
      if (isValidWarehouseDir(sub)) {
        return { kind: 'warehouse-dir', path: sub, sourceHint: 'auto-relative' }
      }
      const deliveryTar = findWarehouseTarInDir(join(sub, '交付'))
      if (deliveryTar !== undefined) {
        return { kind: 'warehouse-tar', path: deliveryTar, sourceHint: 'auto-relative' }
      }
    }
    const directTar = findWarehouseTarInDir(root)
    if (directTar !== undefined) {
      return { kind: 'warehouse-tar', path: directTar, sourceHint: 'auto-relative' }
    }
  }
  return undefined
}

/**
 * Streaming byte reader over an async iterable of Buffers (O(1) memory).
 */
class StreamingTarReader {
  constructor(iterable) {
    this.iterator = iterable[Symbol.asyncIterator]()
    this.buffer = Buffer.alloc(0)
    this.offset = 0
    this.eof = false
  }

  async fill() {
    if (this.eof) return false
    const { value, done } = await this.iterator.next()
    if (done) {
      this.eof = true
      return false
    }
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value)
    if (chunk.length === 0) return this.fill()
    if (this.offset >= this.buffer.length) {
      this.buffer = chunk
      this.offset = 0
    } else if (this.offset === 0) {
      this.buffer = Buffer.concat([this.buffer, chunk])
    } else {
      this.buffer = Buffer.concat([this.buffer.subarray(this.offset), chunk])
      this.offset = 0
    }
    return true
  }

  async readExact(count, allowEofAtStart = false) {
    if (count === 0) return Buffer.alloc(0)
    while (this.buffer.length - this.offset < count) {
      const hadBytes = this.buffer.length - this.offset > 0
      const gotMore = await this.fill()
      if (!gotMore) {
        if (allowEofAtStart && !hadBytes) return null
        throw new Error(`Unexpected EOF while reading tar archive (needed ${count} bytes)`)
      }
    }
    const slice = this.buffer.subarray(this.offset, this.offset + count)
    this.offset += count
    return slice
  }

  async pipeExact(count, onChunk) {
    let remaining = count
    while (remaining > 0) {
      if (this.offset >= this.buffer.length) {
        const gotMore = await this.fill()
        if (!gotMore) throw new Error(`Unexpected EOF while extracting tar entry (${remaining} bytes left)`)
      }
      const available = this.buffer.length - this.offset
      const take = Math.min(available, remaining)
      const chunk = this.buffer.subarray(this.offset, this.offset + take)
      this.offset += take
      remaining -= take
      await onChunk(chunk)
    }
  }

  async skipExact(count) {
    let remaining = count
    while (remaining > 0) {
      if (this.offset >= this.buffer.length) {
        const gotMore = await this.fill()
        if (!gotMore) throw new Error(`Unexpected EOF while skipping tar padding (${remaining} bytes left)`)
      }
      const available = this.buffer.length - this.offset
      const take = Math.min(available, remaining)
      this.offset += take
      remaining -= take
    }
  }
}

function parseTarSize(field) {
  if ((field[0] & 0x80) !== 0) {
    // GNU base-256 big-endian integer (positive only).
    let val = BigInt(field[0] & 0x7f)
    if ((field[0] & 0x40) !== 0) {
      throw new Error('Negative GNU base-256 tar entry size is not supported')
    }
    for (let i = 1; i < field.length; i += 1) {
      val = (val << 8n) | BigInt(field[i])
    }
    if (val > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`Tar entry exceeds safe integer size: ${val.toString()}`)
    }
    return Number(val)
  }
  const text = field.toString('ascii').replace(/\0.*$/u, '').trim()
  if (text === '') return 0
  if (!/^[0-7]+$/u.test(text)) {
    throw new Error(`Invalid octal tar entry size: ${text}`)
  }
  return Number.parseInt(text, 8)
}

function readCStringUtf8(buf) {
  const nul = buf.indexOf(0)
  return (nul === -1 ? buf : buf.subarray(0, nul)).toString('utf8')
}

function parsePaxRecords(buf) {
  const records = new Map()
  let pos = 0
  while (pos < buf.length) {
    const spaceIdx = buf.indexOf(0x20, pos)
    if (spaceIdx === -1) break
    const lenText = buf.subarray(pos, spaceIdx).toString('ascii')
    const recLen = Number.parseInt(lenText, 10)
    if (!Number.isSafeInteger(recLen) || recLen <= 0 || pos + recLen > buf.length) break
    const body = buf.subarray(spaceIdx + 1, pos + recLen - 1).toString('utf8')
    const eqIdx = body.indexOf('=')
    if (eqIdx > 0) {
      records.set(body.slice(0, eqIdx), body.slice(eqIdx + 1))
    }
    pos += recLen
  }
  return records
}

/**
 * Iterate every entry of a `.tar.gz` archive sequentially with O(1) streaming memory.
 */
async function forEachTarGzEntry(tarGzPath, onEntry) {
  const fileStream = createReadStream(tarGzPath)
  const gunzip = createGunzip()
  fileStream.on('error', err => gunzip.destroy(err))
  fileStream.pipe(gunzip)

  const reader = new StreamingTarReader(gunzip)
  let paxPath
  let paxSize
  let gnuLongName

  try {
    while (true) {
      const header = await reader.readExact(TAR_BLOCK_BYTES, true)
      if (header === null) break
      if (header.every(byte => byte === 0)) break

      const rawType = header[156]
      const typeflag = rawType === 0 ? '0' : String.fromCharCode(rawType)
      const baseName = readCStringUtf8(header.subarray(0, 100))
      const magic = header.subarray(257, 263).toString('ascii')
      const prefix = magic.startsWith('ustar') ? readCStringUtf8(header.subarray(345, 500)) : ''
      const headerSize = parseTarSize(header.subarray(124, 136))
      const padding = (TAR_BLOCK_BYTES - (headerSize % TAR_BLOCK_BYTES)) % TAR_BLOCK_BYTES

      if (typeflag === 'x') {
        const meta = await reader.readExact(headerSize)
        await reader.skipExact(padding)
        const recs = parsePaxRecords(meta)
        if (recs.has('path')) paxPath = recs.get('path')
        if (recs.has('size')) {
          const parsed = Number.parseInt(recs.get('size'), 10)
          if (Number.isSafeInteger(parsed) && parsed >= 0) paxSize = parsed
        }
        continue
      }
      if (typeflag === 'L') {
        const meta = await reader.readExact(headerSize)
        await reader.skipExact(padding)
        gnuLongName = readCStringUtf8(meta)
        continue
      }
      if (typeflag === 'g' || typeflag === 'K') {
        await reader.skipExact(headerSize + padding)
        continue
      }

      const fullName = paxPath ?? gnuLongName ?? (prefix ? `${prefix}/${baseName}` : baseName)
      const entrySize = paxSize ?? headerSize
      paxPath = undefined
      paxSize = undefined
      gnuLongName = undefined

      if (typeflag === '5' && entrySize !== 0) {
        throw new Error(`Directory tar entry must have zero size: ${fullName} (size=${entrySize})`)
      }
      if (fullName === '.' || fullName === './') {
        if (typeflag !== '5' || entrySize !== 0) {
          throw new Error(`Disallowed root file entry in tar archive: ${fullName} (typeflag=${typeflag}, size=${entrySize})`)
        }
        continue
      }

      const entryPadding = (TAR_BLOCK_BYTES - (entrySize % TAR_BLOCK_BYTES)) % TAR_BLOCK_BYTES
      let consumed = false
      const pipeTo = async (writeChunk) => {
        if (consumed) throw new Error(`Tar entry already consumed: ${fullName}`)
        consumed = true
        await reader.pipeExact(entrySize, writeChunk)
        await reader.skipExact(entryPadding)
      }
      const readBuffer = async (maxBytes) => {
        if (entrySize > maxBytes) {
          throw new Error(`Tar entry exceeds maximum buffered size (${entrySize} > ${maxBytes}): ${fullName}`)
        }
        const chunks = []
        await pipeTo(async (chunk) => {
          chunks.push(Buffer.from(chunk))
        })
        return Buffer.concat(chunks)
      }

      await onEntry({ name: fullName, typeflag, size: entrySize, pipeTo, readBuffer })
      if (!consumed) {
        await reader.skipExact(entrySize + entryPadding)
      }
    }
  } finally {
    gunzip.destroy()
    fileStream.destroy()
  }
}

async function writeStreamWithHash(destPath, pipeTo) {
  mkdirSync(dirname(destPath), { recursive: true })
  const out = createWriteStream(destPath, { flags: 'w', mode: 0o644 })
  const hash = createHash('sha256')
  let sizeBytes = 0
  let streamError
  out.on('error', (err) => { streamError = err })
  try {
    await pipeTo(async (chunk) => {
      if (streamError) throw streamError
      hash.update(chunk)
      sizeBytes += chunk.length
      if (!out.write(chunk)) {
        await once(out, 'drain')
      }
    })
    out.end()
    await once(out, 'finish')
    if (streamError) throw streamError
  } catch (error) {
    out.destroy()
    rmSync(destPath, { force: true })
    throw error
  }
  return { sha256: hash.digest('hex'), sizeBytes }
}

/**
 * Map a Verdaccio registry-storage tar entry path to a safe `npm/`-relative path.
 * Returns `undefined` for non-`.tgz` files or entries outside `<pkg>/<file>.tgz`
 * and `@scope/<pkg>/<file>.tgz`.
 */
function mapRegistryStorageTgzPath(rawName) {
  const normalized = stripLeadingDotSlash(rawName)
  if (!isSafeRelativePosixPath(normalized)) return null
  if (!normalized.endsWith('.tgz')) return undefined
  let parts = normalized.split('/')
  if (parts[0] === 'storage' && (parts.length === 3 || parts.length === 4)) {
    parts = parts.slice(1)
  }
  if (parts.length === 2) {
    const [pkg, file] = parts
    if (pkg.startsWith('.') || !SAFE_PKG_SEGMENT_PATTERN.test(pkg) || !SAFE_TARBALL_NAME_PATTERN.test(file)) {
      return undefined
    }
    return `${pkg}/${file}`
  }
  if (parts.length === 3) {
    const [scope, pkg, file] = parts
    if (!SAFE_SCOPE_SEGMENT_PATTERN.test(scope) || pkg.startsWith('.') || !SAFE_PKG_SEGMENT_PATTERN.test(pkg) || !SAFE_TARBALL_NAME_PATTERN.test(file)) {
      return undefined
    }
    return `${scope}/${pkg}/${file}`
  }
  return undefined
}

async function extractRegistryStorageTarGz(registryTarGzPath, npmOutDir, skipped, recordedNpm) {
  mkdirSync(npmOutDir, { recursive: true })
  await forEachTarGzEntry(registryTarGzPath, async (entry) => {
    if (entry.typeflag === '5') return
    if (entry.typeflag === '1' || entry.typeflag === '2') {
      skipped.symlinks += 1
      return
    }
    if (entry.typeflag !== '0') {
      skipped.nonTgz += 1
      return
    }
    const mapped = mapRegistryStorageTgzPath(entry.name)
    if (mapped === null) {
      skipped.unsafePaths += 1
      return
    }
    if (mapped === undefined) {
      skipped.nonTgz += 1
      return
    }
    if (isForbiddenSeedFile(mapped)) {
      throw new Error(`Refusing registry tarball: forbidden CA private key entry detected: ${entry.name}`)
    }
    const destPath = join(npmOutDir, ...mapped.split('/'))
    const { sha256, sizeBytes } = await writeStreamWithHash(destPath, entry.pipeTo)
    const prev = recordedNpm.get(mapped)
    if (prev !== undefined && prev.sha256 !== sha256) {
      throw new Error(`Duplicate npm tarball path with conflicting SHA-256: ${mapped}`)
    }
    recordedNpm.set(mapped, { sha256, sizeBytes })
  })
}

function validateCatalogJson(filePath, kind) {
  const size = statSync(filePath).size
  if (size > MAX_CATALOG_JSON_BYTES) {
    throw new Error(`${kind} exceeds maximum allowed JSON size: ${filePath} (${size} bytes)`)
  }
  const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
  if (parsed === null || typeof parsed !== 'object') {
    throw new Error(`${kind} is not a JSON object: ${filePath}`)
  }
  if (kind === 'index.template.json') {
    if (!Array.isArray(parsed.plugins) || parsed.plugins.length === 0) {
      throw new Error(`index.template.json must contain a non-empty plugins array: ${filePath}`)
    }
    return parsed.plugins.length
  }
  if (kind === 'skills.json') {
    if (!Array.isArray(parsed.skills) || parsed.skills.length === 0) {
      throw new Error(`skills.json must contain a non-empty skills array: ${filePath}`)
    }
    return parsed.skills.length
  }
  throw new Error(`Unknown catalog file kind: ${kind}`)
}

function writeSeedManifest(stagingDir, sourceType, counts, skippedEntries) {
  const files = listFilesRecursivelyChecked(stagingDir)
    .filter(rel => rel !== 'SEED_MANIFEST.json')
    .sort()
    .map(rel => {
      const full = join(stagingDir, ...rel.split('/'))
      return {
        path: normalizePosix(rel),
        sha256: sha256FileSync(full),
        sizeBytes: statSync(full).size,
      }
    })
  const manifest = {
    schema: 1,
    generatedAt: new Date().toISOString(),
    sourceType,
    counts: {
      plugins: counts.plugins,
      npmTarballs: counts.npmTarballs,
      skills: counts.skills,
      skillPackages: counts.skillPackages,
      files: files.length,
    },
    skippedEntries,
    files,
  }
  writeFileSync(join(stagingDir, 'SEED_MANIFEST.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return manifest
}

/**
 * Verify an existing `plugin-seed/` directory against its `SEED_MANIFEST.json`,
 * ensuring zero symlinks, zero forbidden CA private keys, exact SHA-256 and
 * byte sizes, valid JSON catalogs, and matching skill archive filenames.
 */
export function verifyPluginSeed(outputDir, options = {}) {
  const logger = options.logger ?? (() => {})
  const resolved = assertNoSymlinkInAncestors(outputDir)
  if (!existsSync(resolved)) {
    throw new Error(`plugin-seed directory does not exist: ${resolved}`)
  }
  const info = lstatSync(resolved)
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`plugin-seed path is not a real directory: ${resolved}`)
  }

  const allFiles = listFilesRecursivelyChecked(resolved)
  for (const required of ['index.template.json', 'skills.json', 'SEED_MANIFEST.json']) {
    if (!allFiles.includes(required)) {
      throw new Error(`plugin-seed is missing required file: ${required}`)
    }
  }

  const manifestPath = join(resolved, 'SEED_MANIFEST.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (manifest === null || typeof manifest !== 'object' || manifest.schema !== 1 || !Array.isArray(manifest.files)) {
    throw new Error(`Invalid SEED_MANIFEST.json in ${resolved}: expected schema=1 and files array`)
  }

  const expectedMap = new Map()
  for (const entry of manifest.files) {
    if (entry === null || typeof entry !== 'object' || !isSafeRelativePosixPath(entry.path)) {
      throw new Error(`Invalid file entry path in SEED_MANIFEST.json: ${JSON.stringify(entry?.path)}`)
    }
    if (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(entry.sha256)) {
      throw new Error(`Invalid sha256 in SEED_MANIFEST.json for ${entry.path}`)
    }
    if (!Number.isSafeInteger(entry.sizeBytes) || entry.sizeBytes < 0) {
      throw new Error(`Invalid sizeBytes in SEED_MANIFEST.json for ${entry.path}`)
    }
    if (isForbiddenSeedFile(entry.path)) {
      throw new Error(`Forbidden CA private key listed in SEED_MANIFEST.json: ${entry.path}`)
    }
    expectedMap.set(entry.path, entry)
  }

  const actualFiles = allFiles.filter(rel => rel !== 'SEED_MANIFEST.json').sort()
  const actualSet = new Set(actualFiles)
  for (const [rel, entry] of expectedMap) {
    if (!actualSet.has(rel)) {
      throw new Error(`plugin-seed file missing compared to SEED_MANIFEST.json: ${rel}`)
    }
    const full = join(resolved, ...rel.split('/'))
    const actualSize = statSync(full).size
    if (actualSize !== entry.sizeBytes) {
      throw new Error(`plugin-seed size mismatch for ${rel}: expected ${entry.sizeBytes}, got ${actualSize}`)
    }
    const actualSha = sha256FileSync(full)
    if (actualSha !== entry.sha256.toLowerCase()) {
      throw new Error(`plugin-seed SHA-256 mismatch for ${rel}: expected ${entry.sha256}, got ${actualSha}`)
    }
    if (rel.startsWith('skills/packages/')) {
      const match = SKILL_ARCHIVE_PATTERN.exec(basename(rel))
      if (match === null) {
        throw new Error(`Invalid skill package filename (expected <sha256>.tar.gz): ${rel}`)
      }
      if (match[1].toLowerCase() !== actualSha) {
        throw new Error(`Skill archive filename does not match actual SHA-256: ${rel} (actual ${actualSha})`)
      }
    }
  }
  for (const rel of actualFiles) {
    if (!expectedMap.has(rel)) {
      throw new Error(`Unexpected extra file not listed in SEED_MANIFEST.json: ${rel}`)
    }
  }

  const pluginCount = validateCatalogJson(join(resolved, 'index.template.json'), 'index.template.json')
  const skillCount = validateCatalogJson(join(resolved, 'skills.json'), 'skills.json')
  const npmTarballCount = actualFiles.filter(rel => rel.startsWith('npm/') && rel.endsWith('.tgz')).length
  const skillPackageCount = actualFiles.filter(rel => rel.startsWith('skills/packages/') && rel.endsWith('.tar.gz')).length

  if (manifest.counts !== undefined) {
    if (manifest.counts.plugins !== pluginCount) {
      throw new Error(`SEED_MANIFEST.json plugin count mismatch: manifest=${manifest.counts.plugins}, catalog=${pluginCount}`)
    }
    if (manifest.counts.skills !== skillCount) {
      throw new Error(`SEED_MANIFEST.json skills count mismatch: manifest=${manifest.counts.skills}, catalog=${skillCount}`)
    }
    if (manifest.counts.npmTarballs !== npmTarballCount) {
      throw new Error(`SEED_MANIFEST.json npmTarballs count mismatch: manifest=${manifest.counts.npmTarballs}, actual=${npmTarballCount}`)
    }
    if (manifest.counts.skillPackages !== skillPackageCount) {
      throw new Error(`SEED_MANIFEST.json skillPackages count mismatch: manifest=${manifest.counts.skillPackages}, actual=${skillPackageCount}`)
    }
  }

  const summary = {
    outputDir: resolved,
    plugins: pluginCount,
    npmTarballs: npmTarballCount,
    skills: skillCount,
    skillPackages: skillPackageCount,
    files: actualFiles.length,
  }
  logger(`verified plugin-seed OK: plugins=${summary.plugins}, npmTarballs=${summary.npmTarballs}, skills=${summary.skills}, skillPackages=${summary.skillPackages}, files=${summary.files}`)
  return summary
}

function replaceOutputDirSafely(stagingDir, outputDir, allowReplace) {
  if (existsSync(outputDir)) {
    const info = lstatSync(outputDir)
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`Refusing to overwrite non-directory output path: ${outputDir}`)
    }
    const existingEntries = readdirSync(outputDir)
    if (existingEntries.length > 0 && !allowReplace) {
      const looksLikeSeed = existingEntries.includes('SEED_MANIFEST.json')
        || (existingEntries.length === 1 && existingEntries[0] === 'README.txt')
      if (!looksLikeSeed) {
        throw new Error(`Output directory is not empty and does not look like an existing plugin-seed directory: ${outputDir}`)
      }
    }
    const backupDir = join(dirname(outputDir), `.plugin-seed-old-${process.pid}-${Date.now()}`)
    renameSync(outputDir, backupDir)
    try {
      renameSync(stagingDir, outputDir)
    } catch (error) {
      renameSync(backupDir, outputDir)
      throw error
    }
    rmSync(backupDir, { recursive: true, force: true })
  } else {
    renameSync(stagingDir, outputDir)
  }
  if (process.platform !== 'win32') {
    chmodSync(outputDir, 0o755)
  }
}

/**
 * Assemble a standard verified `plugin-seed/` directory from either an
 * unpacked warehouse directory or a `harness-offline-warehouse-*.tar.gz` archive.
 */
export async function preparePluginSeed(options) {
  const logger = options.logger ?? (() => {})
  if (!options.outputDir) throw new Error('--output <dir> is required')
  const outputDir = assertNoSymlinkInAncestors(options.outputDir)
  assertNotInsideGitRepo(outputDir)

  let sourceType
  let sourcePath
  if (options.warehouseTar && options.warehouseDir) {
    throw new Error('Specify only one of --warehouse-tar or --warehouse-dir')
  }
  if (options.warehouseTar) {
    sourceType = 'warehouse-tar'
    sourcePath = assertNoSymlinkInAncestors(options.warehouseTar)
  } else if (options.warehouseDir) {
    sourceType = 'warehouse-dir'
    sourcePath = assertNoSymlinkInAncestors(options.warehouseDir)
  } else {
    const detected = detectWarehouseSource({ cwd: options.cwd, repoRoot: options.repoRoot })
    if (detected === undefined) {
      throw new Error(
        'Could not auto-detect plugin warehouse source. Pass --warehouse-tar <path>, '
        + '--warehouse-dir <path>, or set DSH_PLUGIN_SEED_SOURCE.',
      )
    }
    sourceType = detected.kind
    sourcePath = detected.path
    logger(`auto-detected source (${detected.sourceHint}): ${sourcePath}`)
  }

  if (!existsSync(sourcePath)) {
    throw new Error(`Warehouse source does not exist: ${sourcePath}`)
  }
  const srcInfo = lstatSync(sourcePath)
  if (srcInfo.isSymbolicLink()) {
    throw new Error(`Refusing symbolic link warehouse source: ${sourcePath}`)
  }
  if (sourceType === 'warehouse-dir' && !srcInfo.isDirectory()) {
    throw new Error(`--warehouse-dir is not a directory: ${sourcePath}`)
  }
  if (sourceType === 'warehouse-tar' && !srcInfo.isFile()) {
    throw new Error(`--warehouse-tar is not a file: ${sourcePath}`)
  }

  const parentDir = dirname(outputDir)
  mkdirSync(parentDir, { recursive: true })
  const stagingDir = mkdtempSync(join(parentDir, '.plugin-seed-staging-'))
  const tempDirs = [stagingDir]
  const skipped = { symlinks: 0, nonTgz: 0, unsafePaths: 0 }
  const recordedNpm = new Map()
  let skillPackagesCount = 0

  try {
    mkdirSync(join(stagingDir, 'npm'), { recursive: true })
    mkdirSync(join(stagingDir, 'skills', 'packages'), { recursive: true })

    if (sourceType === 'warehouse-dir') {
      if (!isValidWarehouseDir(sourcePath)) {
        throw new Error(`Invalid warehouse directory (missing market/index.template.json, market/skills.json, seed/registry-storage.tar.gz, or skills/packages/): ${sourcePath}`)
      }
      const indexSrc = assertNoSymlinkInAncestors(join(sourcePath, 'market', 'index.template.json'))
      const skillsSrc = assertNoSymlinkInAncestors(join(sourcePath, 'market', 'skills.json'))
      const seedTarSrc = assertNoSymlinkInAncestors(join(sourcePath, 'seed', 'registry-storage.tar.gz'))
      const skillPkgDir = assertNoSymlinkInAncestors(join(sourcePath, 'skills', 'packages'))

      cpSync(indexSrc, join(stagingDir, 'index.template.json'), { dereference: false })
      cpSync(skillsSrc, join(stagingDir, 'skills.json'), { dereference: false })

      logger(`extracting npm tarballs from ${seedTarSrc}`)
      await extractRegistryStorageTarGz(seedTarSrc, join(stagingDir, 'npm'), skipped, recordedNpm)

      const pkgEntries = readdirSync(skillPkgDir).sort()
      for (const name of pkgEntries) {
        const full = join(skillPkgDir, name)
        const info = lstatSync(full)
        if (info.isSymbolicLink()) {
          skipped.symlinks += 1
          continue
        }
        if (!info.isFile()) continue
        const match = SKILL_ARCHIVE_PATTERN.exec(name)
        if (match === null) {
          throw new Error(`Unexpected file in skills/packages/ (expected <sha256>.tar.gz): ${name}`)
        }
        if (isForbiddenSeedFile(name)) {
          throw new Error(`Forbidden CA private key file detected in skills/packages/: ${name}`)
        }
        const actualSha = sha256FileSync(full)
        if (actualSha !== match[1].toLowerCase()) {
          throw new Error(`Skill archive SHA-256 mismatch: ${name} (actual ${actualSha})`)
        }
        cpSync(full, join(stagingDir, 'skills', 'packages', name), { dereference: false })
        skillPackagesCount += 1
      }
    } else {
      const workTmp = mkdtempSync(join(os.tmpdir(), 'dsh-plugin-seed-src-'))
      tempDirs.push(workTmp)
      const extractedRegistryTar = join(workTmp, 'registry-storage.tar.gz')
      let foundIndex = false
      let foundSkills = false
      let foundRegistryTar = false
      let detectedPrefix

      const checkPrefix = (rel, suffix) => {
        const prefix = rel.slice(0, rel.length - suffix.length)
        if (detectedPrefix === undefined) detectedPrefix = prefix
        else if (detectedPrefix !== prefix) {
          throw new Error(`Warehouse archive contains inconsistent root prefixes: "${detectedPrefix}" vs "${prefix}"`)
        }
      }

      logger(`scanning warehouse archive ${sourcePath}`)
      await forEachTarGzEntry(sourcePath, async (entry) => {
        if (entry.typeflag === '5') return
        if (entry.typeflag === '1' || entry.typeflag === '2') {
          skipped.symlinks += 1
          return
        }
        if (entry.typeflag !== '0') return

        const normalized = stripLeadingDotSlash(entry.name)
        if (!isSafeRelativePosixPath(normalized)) {
          skipped.unsafePaths += 1
          return
        }
        if (normalized === 'market/index.template.json' || normalized.endsWith('/market/index.template.json')) {
          checkPrefix(normalized, 'market/index.template.json')
          if (entry.size > MAX_CATALOG_JSON_BYTES) {
            throw new Error(`index.template.json exceeds max size (${entry.size} bytes)`)
          }
          await writeStreamWithHash(join(stagingDir, 'index.template.json'), entry.pipeTo)
          foundIndex = true
          return
        }
        if (normalized === 'market/skills.json' || normalized.endsWith('/market/skills.json')) {
          checkPrefix(normalized, 'market/skills.json')
          if (entry.size > MAX_CATALOG_JSON_BYTES) {
            throw new Error(`skills.json exceeds max size (${entry.size} bytes)`)
          }
          await writeStreamWithHash(join(stagingDir, 'skills.json'), entry.pipeTo)
          foundSkills = true
          return
        }
        if (normalized === 'seed/registry-storage.tar.gz' || normalized.endsWith('/seed/registry-storage.tar.gz')) {
          checkPrefix(normalized, 'seed/registry-storage.tar.gz')
          await writeStreamWithHash(extractedRegistryTar, entry.pipeTo)
          foundRegistryTar = true
          return
        }
        const skillMatch = /(?:^|\/)(skills\/packages\/([0-9a-f]{64}\.tar\.gz))$/i.exec(normalized)
        if (skillMatch !== null) {
          checkPrefix(normalized, skillMatch[1])
          const filename = skillMatch[2]
          const expectedSha = filename.slice(0, 64).toLowerCase()
          const { sha256 } = await writeStreamWithHash(join(stagingDir, 'skills', 'packages', filename), entry.pipeTo)
          if (sha256 !== expectedSha) {
            throw new Error(`Skill archive SHA-256 mismatch in warehouse tar: ${filename} (actual ${sha256})`)
          }
          skillPackagesCount += 1
        }
      })

      if (!foundIndex) throw new Error('Warehouse archive missing market/index.template.json')
      if (!foundSkills) throw new Error('Warehouse archive missing market/skills.json')
      if (!foundRegistryTar) throw new Error('Warehouse archive missing seed/registry-storage.tar.gz')

      logger('extracting npm tarballs from seed/registry-storage.tar.gz')
      await extractRegistryStorageTarGz(extractedRegistryTar, join(stagingDir, 'npm'), skipped, recordedNpm)
    }

    const pluginCount = validateCatalogJson(join(stagingDir, 'index.template.json'), 'index.template.json')
    const skillCount = validateCatalogJson(join(stagingDir, 'skills.json'), 'skills.json')
    if (recordedNpm.size === 0) {
      throw new Error('No valid npm .tgz tarballs extracted from seed/registry-storage.tar.gz')
    }
    if (skillPackagesCount === 0) {
      throw new Error('No standalone skill archives found in skills/packages/')
    }

    writeSeedManifest(
      stagingDir,
      sourceType,
      {
        plugins: pluginCount,
        npmTarballs: recordedNpm.size,
        skills: skillCount,
        skillPackages: skillPackagesCount,
      },
      skipped,
    )

    verifyPluginSeed(stagingDir, { logger: () => {} })
    replaceOutputDirSafely(stagingDir, outputDir, Boolean(options.replace))
    // stagingDir has been moved to outputDir; do not remove it in finally.
    tempDirs.shift()

    const summary = {
      outputDir,
      sourceType,
      sourcePath,
      plugins: pluginCount,
      npmTarballs: recordedNpm.size,
      skills: skillCount,
      skillPackages: skillPackagesCount,
      skipped,
    }
    logger(
      `prepared plugin-seed OK: ${outputDir} `
      + `(plugins=${summary.plugins}, npmTarballs=${summary.npmTarballs}, `
      + `skills=${summary.skills}, skillPackages=${summary.skillPackages}, `
      + `skippedSymlinks=${skipped.symlinks}, skippedNonTgz=${skipped.nonTgz}, skippedUnsafe=${skipped.unsafePaths})`,
    )
    return summary
  } finally {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

function parseCliArgs(argv) {
  const opts = { verifyOnly: false, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      opts.help = true
      continue
    }
    if (arg === '--verify-only') {
      opts.verifyOnly = true
      continue
    }
    const readValue = (flag) => {
      if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1)
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) {
        throw new Error(`Option ${flag} requires a value`)
      }
      i += 1
      return next
    }
    if (arg === '--output' || arg.startsWith('--output=')) {
      opts.outputDir = readValue('--output')
      continue
    }
    if (arg === '--warehouse-tar' || arg.startsWith('--warehouse-tar=')) {
      opts.warehouseTar = readValue('--warehouse-tar')
      continue
    }
    if (arg === '--warehouse-dir' || arg.startsWith('--warehouse-dir=')) {
      opts.warehouseDir = readValue('--warehouse-dir')
      continue
    }
    throw new Error(`Unknown option: ${arg}`)
  }
  return opts
}

async function main() {
  const logger = (message) => console.log(`[prepare-plugin-seed] ${message}`)
  const opts = parseCliArgs(process.argv.slice(2))
  if (opts.help) {
    process.stdout.write(USAGE)
    return
  }
  if (!opts.outputDir) {
    process.stderr.write(USAGE)
    throw new Error('--output <dir> is required')
  }
  if (opts.verifyOnly) {
    verifyPluginSeed(opts.outputDir, { logger })
    return
  }
  await preparePluginSeed({
    outputDir: opts.outputDir,
    warehouseTar: opts.warehouseTar,
    warehouseDir: opts.warehouseDir,
    logger,
  })
}

const entrypoint = process.argv[1]
if (entrypoint !== undefined && resolve(entrypoint) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[prepare-plugin-seed] ERROR: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
}
