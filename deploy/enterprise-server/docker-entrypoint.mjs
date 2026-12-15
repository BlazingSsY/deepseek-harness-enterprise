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
 * It also prepares the state volume: the enterprise database startup requires
 * its data directory to exist with mode 0700 and no group/other bits, so the
 * entrypoint creates/fixes `/var/lib/dsh-enterprise` before booting.
 */

import os from 'node:os'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, realpathSync, statSync } from 'node:fs'

const DEFAULT_DATA_DIR = '/var/lib/dsh-enterprise'
const DEFAULT_PORT = 18088

function log(message) {
  process.stdout.write(`[docker-entrypoint] ${message}\n`)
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

  process.env['DSH_ENTERPRISE_DATA_DIR'] ??= dataDir
  process.env['DSH_ENTERPRISE_HOST'] = resolveHost()
  process.env['DSH_ENTERPRISE_PORT'] ??= String(DEFAULT_PORT)
  process.env['DSH_ENTERPRISE_DB_PATH'] ??= `${dataDir}/enterprise.sqlite`
  process.env['DSH_HOME'] ??= `${dataDir}/home`
  process.env['DSH_HOSTED_WEB_ENABLED'] ??= '1'
  process.env['DSH_HOSTED_WEB_BIN'] ??= '/app/lib/bin.js'
  if (process.env['DSH_HOSTED_WEB_EXTRA_CA_CERTS'] === undefined && existsSync('/certs/ca.pem')) {
    process.env['DSH_HOSTED_WEB_EXTRA_CA_CERTS'] = '/certs/ca.pem'
  }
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

main()
