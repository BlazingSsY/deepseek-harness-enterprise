#!/usr/bin/env node
/**
 * Container entrypoint for dsh-enterprise-server (offline image).
 *
 * `WebServer.Config` (packages/host/webserver/src/index.ts) rejects wildcard
 * bind addresses (`0.0.0.0` / `::`) as a security measure: every listener must
 * bind one concrete address. Inside a container the concrete address is not
 * known ahead of time, so this entrypoint resolves `DSH_ENTERPRISE_HOST=auto`
 * (or an unset value) to the container's default-route IPv4 interface (via
 * `/proc/net/route`, so multi-network containers with an `internal: true`
 * backend network always bind the port-publishing front network) and falls
 * back to the first non-loopback IPv4 interface if no default route exists.
 * The compose stack publishes that container port to the host via
 * `${DSH_PUBLISH_BIND_IP:-0.0.0.0}:${DSH_PUBLISH_PORT:-30098}:18088`, so
 * clients connect directly over native HTTPS with no reverse proxy in front.
 *
 * Passing `--healthcheck` runs an HTTPS GET against `/healthz` on the same
 * resolved host and port, keeping Docker HEALTHCHECK and the listener in sync.
 *
 * It also prepares the state volume: the enterprise database startup requires
 * its data directory to exist with mode 0700 and no group/other bits, so the
 * entrypoint creates/fixes `/var/lib/dsh-enterprise` before booting.
 */

import https from 'node:https'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'

const DEFAULT_DATA_DIR = '/var/lib/dsh-enterprise'
const DEFAULT_PORT = 18088

function log(message) {
  process.stdout.write(`[docker-entrypoint] ${message}\n`)
}

/**
 * Inspect Linux `/proc/net/route` to find the interface carrying the lowest-
 * metric default IPv4 route (Destination 00000000, Mask 00000000, RTF_UP).
 * In multi-network Docker containers (e.g. an `internal: true` backend
 * network plus a port-publishing front network), Docker places the default
 * route on the non-internal network whose interface receives published port
 * traffic.
 */
function discoverDefaultRouteInterface() {
  let content
  try {
    content = readFileSync('/proc/net/route', 'utf8')
  } catch {
    return undefined
  }
  let bestIface
  let bestMetric = Number.POSITIVE_INFINITY
  const lines = content.trim().split('\n')
  for (let i = 1; i < lines.length; i += 1) {
    const cols = lines[i].trim().split(/\s+/)
    if (cols.length < 8) continue
    const [iface, destination, , flagsHex, , , metricStr, mask] = cols
    const flags = Number.parseInt(flagsHex, 16)
    if (destination !== '00000000' || mask !== '00000000' || (flags & 0x1) === 0) continue
    const metric = Number.parseInt(metricStr, 10)
    const effectiveMetric = Number.isFinite(metric) ? metric : 0
    if (effectiveMetric < bestMetric) {
      bestMetric = effectiveMetric
      bestIface = iface
    }
  }
  return bestIface
}

/**
 * Resolve the container's preferred non-loopback IPv4 address:
 * 1. The IPv4 address on the default-route interface (stable across
 *    multi-network topologies where an internal network may sort before the
 *    port-publishing network).
 * 2. Fallback: the first non-loopback IPv4 address across all interfaces.
 */
function discoverContainerIpv4() {
  const interfaces = os.networkInterfaces()
  const defaultIface = discoverDefaultRouteInterface()
  if (defaultIface !== undefined && Array.isArray(interfaces[defaultIface])) {
    for (const entry of interfaces[defaultIface]) {
      if (entry && entry.family === 'IPv4' && !entry.internal) {
        return { address: entry.address, iface: defaultIface, viaDefaultRoute: true }
      }
    }
  }
  for (const [iface, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry && entry.family === 'IPv4' && !entry.internal) {
        return { address: entry.address, iface, viaDefaultRoute: false }
      }
    }
  }
  return undefined
}

/** Resolve the concrete listener host, honoring `auto`. */
function resolveHost({ quiet = false } = {}) {
  const requested = process.env['DSH_ENTERPRISE_HOST']?.trim() || 'auto'
  if (requested !== 'auto' && requested !== '0.0.0.0' && requested !== '::') {
    return requested
  }
  const discovered = discoverContainerIpv4()
  if (discovered === undefined) {
    process.stderr.write(
      '[docker-entrypoint] no non-loopback IPv4 interface found; set DSH_ENTERPRISE_HOST to an explicit address\n',
    )
    process.exit(1)
  }
  if (!quiet) {
    const source = discovered.viaDefaultRoute
      ? `default-route interface ${discovered.iface}`
      : `fallback interface ${discovered.iface}`
    log(`DSH_ENTERPRISE_HOST=auto resolved to container IPv4 ${discovered.address} (${source})`)
  }
  return discovered.address
}

/** Probe https://<resolved-host>:<port>/healthz for Docker HEALTHCHECK. */
function runHealthcheck() {
  const host = resolveHost({ quiet: true })
  const port = Number(process.env['DSH_ENTERPRISE_PORT'] || DEFAULT_PORT)
  const req = https.request(
    {
      host,
      port,
      path: '/healthz',
      method: 'GET',
      rejectUnauthorized: false,
      timeout: 4000,
    },
    (res) => {
      res.resume()
      process.exit(res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 300 ? 0 : 1)
    },
  )
  req.on('timeout', () => {
    req.destroy()
    process.exit(1)
  })
  req.on('error', () => {
    process.exit(1)
  })
  req.end()
}

/** Ensure the state directory exists with private permissions (mode 0700). */
function prepareStateDir(dataDir) {
  mkdirSync(dataDir, { recursive: true })
  const info = statSync(dataDir)
  if (!info.isDirectory()) throw new Error(`${dataDir} is not a directory`)
  const realpath = realpathSync(dataDir)
  if (realpath !== dataDir) {
    throw new Error(`${dataDir} is a symbolic link; the enterprise database rejects symlinked paths`)
  }
  if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) {
    chmodSync(dataDir, 0o700)
  }
}

function main() {
  const dataDir = process.env['DSH_ENTERPRISE_DATA_DIR'] ?? DEFAULT_DATA_DIR
  prepareStateDir(dataDir)

  process.env['DSH_ENTERPRISE_HOST'] = resolveHost()
  process.env['DSH_ENTERPRISE_PORT'] ??= String(DEFAULT_PORT)
  process.env['DSH_ENTERPRISE_DB_PATH'] ??= `${dataDir}/enterprise.sqlite`
  process.env['DSH_HOME'] ??= `${dataDir}/home`
  if (process.env['DSH_TELEMETRY_DISABLED'] === undefined) process.env['DSH_TELEMETRY_DISABLED'] = '1'

  log(
    `starting dsh --profile enterprise-server on ${process.env['DSH_ENTERPRISE_HOST']}:${process.env['DSH_ENTERPRISE_PORT']}`
      + ` (db: ${process.env['DSH_ENTERPRISE_DB_PATH']})`,
  )

  const child = spawn(process.execPath, ['/app/lib/bin.js', '--profile', 'enterprise-server'], {
    cwd: '/app',
    env: process.env,
    stdio: 'inherit',
  })

  const forward = (signal) => {
    child.kill(signal)
  }
  process.on('SIGTERM', () => forward('SIGTERM'))
  process.on('SIGINT', () => forward('SIGINT'))

  child.on('exit', (code, signal) => {
    process.exitCode = signal !== null ? 1 : code ?? 1
  })
}

if (process.argv.includes('--healthcheck')) {
  runHealthcheck()
} else {
  main()
}
