#!/usr/bin/env node
/**
 * Container entrypoint for dsh-enterprise-server (offline image).
 *
 * `WebServer.Config` (packages/host/webserver/src/index.ts) rejects wildcard
 * bind addresses (`0.0.0.0` / `::`) as a security measure: every listener must
 * bind one concrete address. Inside a container the concrete address is not
 * known ahead of time, so this entrypoint resolves `DSH_ENTERPRISE_HOST=auto`
 * (or an unset value) to the container's first non-loopback IPv4 interface
 * (Docker's bridge network, e.g. 172.x.x.x) and exports that explicit IP for
 * the server. Sibling containers (nginx) then reach it over the compose
 * network as `http://enterprise-server:18088`.
 *
 * Privilege handling: the container starts as root only long enough to
 *  1. prepare `/var/lib/dsh-enterprise` (0700, no symlinks) and migrate any
 *     legacy root-owned state files (SQLite DB, releases, home, users, ...) to
 *     the unprivileged `node` account (UID/GID 1000:1000), skipping read-only
 *     mounts such as `downloads/`;
 *  2. bridge read-only host-mounted TLS material (`/certs/server.key`,
 *     `server.crt`, `ca.pem`) into a root-owned, group-readable runtime
 *     directory (`/run/dsh-runtime-certs`, 0750 root:node) with no-follow
 *     file opens so the unprivileged server can read it;
 *  3. irreversibly drop privileges (initgroups/setgid/setuid) before spawning
 *     the enterprise server and all hosted `dsh web` child processes as 1000.
 *
 * `--healthcheck` drops privileges to 1000:1000 first when invoked as root,
 * then probes `https://<container-ipv4>:18088/healthz`.
 */

import os from 'node:os'
import { spawn } from 'node:child_process'
import {
  chmodSync,
  chownSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_DATA_DIR = '/var/lib/dsh-enterprise'
const DEFAULT_PORT = 18088
const NODE_UID = 1000
const NODE_GID = 1000
const NODE_GROUP_NAME = 'node'
export const RUNTIME_CERT_DIR = '/run/dsh-runtime-certs'
const STOP_GRACE_MS = 10_000

function log(message) {
  process.stdout.write(`[docker-entrypoint] ${message}\n`)
}

function isReadOnlyFsError(error) {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === 'EROFS'
}

/** First non-loopback IPv4 address of this container. */
function discoverContainerIpv4() {
  const interfaces = os.networkInterfaces()
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address
    }
  }
  return undefined
}

/** Resolve the concrete listener host, honoring `auto`. */
function resolveHost() {
  const requested = process.env['DSH_ENTERPRISE_HOST']?.trim() || 'auto'
  if (requested !== 'auto' && requested !== '0.0.0.0' && requested !== '::') {
    return requested
  }
  const ipv4 = discoverContainerIpv4()
  if (ipv4 === undefined) {
    process.stderr.write(
      '[docker-entrypoint] no non-loopback IPv4 interface found; set DSH_ENTERPRISE_HOST to an explicit address\n',
    )
    process.exit(1)
  }
  log(`DSH_ENTERPRISE_HOST=auto resolved to container IPv4 ${ipv4}`)
  return ipv4
}

/** Ensure the state directory exists with private permissions (mode 0700). */
export function prepareStateDir(dataDir) {
  mkdirSync(dataDir, { recursive: true })
  const info = lstatSync(dataDir)
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`${dataDir} is not a real directory; symlinked state paths are rejected`)
  }
  const realpath = realpathSync(dataDir)
  if (realpath !== dataDir) {
    throw new Error(`${dataDir} is a symbolic link; the enterprise database rejects symlinked paths`)
  }
  if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) {
    chmodSync(dataDir, 0o700)
  }
}

function canDropPrivileges() {
  return process.platform !== 'win32'
    && typeof process.getuid === 'function'
    && process.getuid() === 0
    && typeof process.setgid === 'function'
    && typeof process.setuid === 'function'
}

const DEFAULT_FS_OPS = { lstatSync, chownSync, chmodSync, readdirSync }

export function migrateStateOwnership(dataDir, dbPath, uid, gid, ops = DEFAULT_FS_OPS) {
  const downloadsDir = join(dataDir, 'downloads')
  const pluginSeedDir = join(dataDir, 'plugin-seed')
  const rootInfo = ops.lstatSync(dataDir)
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new Error(`${dataDir} is not a real directory; symlinked state paths are rejected`)
  }
  const walk = (target) => {
    if (target === downloadsDir || target.startsWith(downloadsDir + sep)) return
    if (target === pluginSeedDir || target.startsWith(pluginSeedDir + sep)) return
    let info
    try {
      info = ops.lstatSync(target)
    } catch {
      return
    }
    if (info.isSymbolicLink()) return
    try {
      ops.chownSync(target, uid, gid)
    } catch (error) {
      if (isReadOnlyFsError(error)) return
      throw error
    }
    if (info.isDirectory()) {
      for (const entry of ops.readdirSync(target)) walk(join(target, entry))
    }
  }
  walk(dataDir)
  const dbDirectory = dirname(dbPath)
  try {
    if (ops.lstatSync(dbDirectory).isSymbolicLink()) {
      throw new Error(`${dbDirectory} is a symbolic link; refusing to migrate state ownership through a symlink`)
    }
  } catch (error) {
    if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return
    throw error
  }
  let info
  try {
    info = ops.lstatSync(dbPath)
  } catch (error) {
    if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return
    throw error
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`${dbPath} is not a real regular file; refusing to migrate ownership through a symlink`)
  }
  try {
    ops.chownSync(dbPath, uid, gid)
  } catch (error) {
    if (!isReadOnlyFsError(error)) throw error
  }
  ops.chmodSync(dbPath, 0o600)
}

/**
 * Create or validate the root-controlled runtime certificate directory.
 * Rejects symlinks and non-directory entries to prevent path-hijacking of the
 * fixed /run/dsh-runtime-certs bridge location. The directory is owned by
 * root:node with mode 0750 so the unprivileged server can read certificates
 * but cannot replace entries inside it.
 * @param {string} dirPath - Directory path to create or validate.
 * @param {number} uid - Owner UID passed by legacy callers (kept for compatibility).
 * @param {number} gid - Owner GID for the directory group.
 * @returns {string} The validated directory path.
 */
export function ensureRuntimeCertDir(dirPath = RUNTIME_CERT_DIR, uid = NODE_UID, gid = NODE_GID) {
  if (process.getuid?.() === 0) {
    const parent = dirname(dirPath)
    const parentInfo = lstatSync(parent)
    if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) {
      throw new Error(`${parent} must be a real directory, not a symlink or file`)
    }
    if (parentInfo.uid !== 0) {
      throw new Error(`${parent} must be owned by root`)
    }
  }
  let info
  try {
    info = lstatSync(dirPath)
  } catch (error) {
    if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      mkdirSync(dirPath, { recursive: true, mode: 0o750 })
      info = lstatSync(dirPath)
    } else {
      throw error
    }
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`${dirPath} must be a real directory, not a symlink or file`)
  }
  chmodSync(dirPath, 0o750)
  if (process.getuid?.() === 0) chownSync(dirPath, 0, gid)
  return dirPath
}

export function bridgeTlsFile(sourcePath, targetName, mode, uid, gid, runtimeCertDir = RUNTIME_CERT_DIR) {
  if (!existsSync(sourcePath)) return undefined
  ensureRuntimeCertDir(runtimeCertDir, uid, gid)
  const target = join(runtimeCertDir, targetName)
  try {
    const existing = lstatSync(target)
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(`${target} is not a real regular file; refusing to write through a symlink`)
    }
  } catch (error) {
    if (!(error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) {
      throw error
    }
  }
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0)
  const fd = openSync(target, flags, 0o600)
  try {
    writeFileSync(fd, readFileSync(sourcePath))
  } finally {
    closeSync(fd)
  }
  chownSync(target, uid, gid)
  chmodSync(target, mode)
  return target
}

function bridgeRuntimeTlsMaterial(uid, gid) {
  const keySource = process.env['DSH_ENTERPRISE_TLS_KEY']?.trim() || '/certs/server.key'
  const bridgedKey = bridgeTlsFile(keySource, 'server.key', 0o400, uid, gid)
  if (bridgedKey !== undefined) process.env['DSH_ENTERPRISE_TLS_KEY'] = bridgedKey

  const certSource = process.env['DSH_ENTERPRISE_TLS_CERT']?.trim() || '/certs/server.crt'
  const bridgedCert = bridgeTlsFile(certSource, 'server.crt', 0o444, uid, gid)
  if (bridgedCert !== undefined) process.env['DSH_ENTERPRISE_TLS_CERT'] = bridgedCert

  const caCandidates = [
    process.env['DSH_HOSTED_WEB_EXTRA_CA_CERTS']?.trim(),
    process.env['NODE_EXTRA_CA_CERTS']?.trim(),
    '/certs/ca.pem',
  ]
  let bridgedCa
  for (const candidate of caCandidates) {
    if (candidate !== undefined && candidate !== '' && existsSync(candidate)) {
      bridgedCa = bridgeTlsFile(candidate, 'ca.pem', 0o444, uid, gid)
      break
    }
  }
  if (bridgedCa !== undefined) {
    process.env['NODE_EXTRA_CA_CERTS'] = bridgedCa
    if (process.env['DSH_HOSTED_WEB_EXTRA_CA_CERTS'] !== undefined || existsSync('/certs/ca.pem')) {
      process.env['DSH_HOSTED_WEB_EXTRA_CA_CERTS'] = bridgedCa
    }
  }
}

function dropPrivileges(uid, gid) {
  process.initgroups(NODE_GROUP_NAME, gid)
  process.setgid(gid)
  process.setuid(uid)
}

/**
 * Drop the --healthcheck process from root to node (1000:1000) in the safe order.
 * Returns true when privileges were dropped, false when already unprivileged.
 */
export function dropHealthcheckPrivilegesIfRoot(deps = {}) {
  const isRoot = deps.canDropPrivileges ?? canDropPrivileges()
  if (!isRoot) return false
  const initgroups = deps.initgroups ?? ((group, gid) => { process.initgroups(group, gid) })
  const setgid = deps.setgid ?? ((gid) => { process.setgid(gid) })
  const setuid = deps.setuid ?? ((uid) => { process.setuid(uid) })
  const fail = deps.fail ?? (() => { process.exit(1) })
  try {
    initgroups(NODE_GROUP_NAME, NODE_GID)
    setgid(NODE_GID)
    setuid(NODE_UID)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`[docker-entrypoint] healthcheck privilege drop failed: ${message}\n`)
    fail()
    return false
  }
  return true
}

export async function runHealthcheck() {
  dropHealthcheckPrivilegesIfRoot()
  process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0'
  const configured = process.env['DSH_ENTERPRISE_HOST']?.trim()
  const host = configured !== undefined && configured !== '' && configured !== 'auto'
    && configured !== '0.0.0.0' && configured !== '::'
    ? configured
    : discoverContainerIpv4()
  if (host === undefined) process.exit(1)
  const port = process.env['DSH_ENTERPRISE_PORT']?.trim() || String(DEFAULT_PORT)
  try {
    const response = await fetch(`https://${host}:${port}/healthz`)
    process.exit(response.ok ? 0 : 1)
  } catch {
    process.exit(1)
  }
}

function main() {
  if (process.argv.includes('--healthcheck')) {
    void runHealthcheck()
    return
  }

  const dataDir = process.env['DSH_ENTERPRISE_DATA_DIR'] ?? DEFAULT_DATA_DIR
  prepareStateDir(dataDir)

  process.env['DSH_ENTERPRISE_DATA_DIR'] ??= dataDir
  process.env['DSH_ENTERPRISE_DB_PATH'] ??= `${dataDir}/enterprise.sqlite`
  process.env['DSH_HOME'] ??= `${dataDir}/home`
  process.env['DSH_HOSTED_WEB_ENABLED'] ??= '1'
  process.env['DSH_HOSTED_WEB_BIN'] ??= '/app/lib/bin.js'
  if (process.env['DSH_HOSTED_WEB_EXTRA_CA_CERTS'] === undefined && existsSync('/certs/ca.pem')) {
    process.env['DSH_HOSTED_WEB_EXTRA_CA_CERTS'] = '/certs/ca.pem'
  }
  if (process.env['DSH_TELEMETRY_DISABLED'] === undefined) process.env['DSH_TELEMETRY_DISABLED'] = '1'

  const privilegedRoot = canDropPrivileges()
  if (privilegedRoot) {
    log(`migrating ${dataDir} ownership to ${NODE_UID}:${NODE_GID} and bridging TLS material`)
    migrateStateOwnership(dataDir, process.env['DSH_ENTERPRISE_DB_PATH'], NODE_UID, NODE_GID)
    bridgeRuntimeTlsMaterial(NODE_UID, NODE_GID)
  }

  process.env['DSH_ENTERPRISE_HOST'] = resolveHost()
  process.env['DSH_ENTERPRISE_PORT'] ??= String(DEFAULT_PORT)

  log(
    `starting dsh --profile enterprise-server on ${process.env['DSH_ENTERPRISE_HOST']}:${process.env['DSH_ENTERPRISE_PORT']}`
      + ` (db: ${process.env['DSH_ENTERPRISE_DB_PATH']})`,
  )

  const spawnOptions = {
    cwd: '/app',
    env: process.env,
    stdio: 'inherit',
  }
  if (privilegedRoot) {
    dropPrivileges(NODE_UID, NODE_GID)
    spawnOptions.uid = NODE_UID
    spawnOptions.gid = NODE_GID
  }

  const child = spawn(process.execPath, ['/app/lib/bin.js', '--profile', 'enterprise-server'], spawnOptions)

  let killTimer
  const forward = (signal) => {
    try {
      child.kill(signal)
    } catch {
      // Child already exited.
    }
    if (killTimer === undefined) {
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // Child already exited.
        }
      }, STOP_GRACE_MS)
      killTimer.unref()
    }
  }
  process.on('SIGTERM', () => forward('SIGTERM'))
  process.on('SIGINT', () => forward('SIGINT'))

  child.on('exit', (code, signal) => {
    if (killTimer !== undefined) clearTimeout(killTimer)
    process.exitCode = signal !== null ? 1 : code ?? 1
  })
}

const entrypoint = process.argv[1]
if (entrypoint !== undefined && resolve(entrypoint) === fileURLToPath(import.meta.url)) main()
