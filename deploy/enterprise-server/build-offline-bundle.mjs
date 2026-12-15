#!/usr/bin/env node
/**
 * Build the offline Docker deployment bundle for the harness.jz enterprise
 * server (R121-R125, nginx-only path).
 *
 * What it does, in order:
 *  1. Verifies the workspace is built (compiled lib/ outputs + admin console
 *     static assets exist).
 *  2. Stages a Docker build context containing the pnpm workspace minus
 *     node_modules, plus this directory's Dockerfile / entrypoint / client
 *     key helper, with the base image digest resolved into the Dockerfile.
 *  3. Builds dsh-enterprise-server:0.1.1-offline (linux/amd64).
 *  4. Pulls nginx:stable-alpine (linux/amd64) and records both images' exact
 *     tags/digests/sizes in IMAGES_MANIFEST.json.
 *  5. Exports both runtime images into <bundle>/images/*.tar.
 *  6. Copies the compose/nginx/env/deploy files into <bundle>.
 *  7. Writes SHA256SUMS.txt covering every bundle file (tars, configs,
 *     certs, scripts, manifest).
 *
 * Existing pairing material in the bundle (ca.key, ca.pem, server.crt,
 * server.key, client-embed-metadata.json, Corefile.harness.jz,
 * dnsmasq-harness.jz.conf, register-client-key.mjs) is never touched.
 *
 * Usage (from the repository root, workspace already built):
 *   node deploy/enterprise-server/build-offline-bundle.mjs \
 *     --bundle "D:\Application\Antigravity\Download\enterprise-server-deploy-harness.jz"
 */

import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '../..')
const SERVER_TAG = 'dsh-enterprise-server:0.1.1-offline'
const NGINX_TAG = 'nginx:stable-alpine'
const PLATFORM = 'linux/amd64'

const args = process.argv.slice(2)
const bundleArg = args.find(a => !a.startsWith('--'))
const bundleDirArg = args.includes('--bundle') ? args[args.indexOf('--bundle') + 1] : undefined
const BUNDLE_DIR = resolve(bundleDirArg ?? bundleArg ?? 'D:/Application/Antigravity/Download/enterprise-server-deploy-harness.jz')

function log(message) { console.log(`[build-offline-bundle] ${message}`) }
function die(message) { console.error(`[build-offline-bundle] ERROR: ${message}`); process.exit(1) }

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, { encoding: 'utf8', ...options })
  if (result.error !== undefined) die(`failed to run ${command}: ${result.error.message}`)
  if (result.status !== 0) die(`${command} ${commandArgs.join(' ')} failed:\n${result.stdout ?? ''}\n${result.stderr ?? ''}`)
  return result
}

function inspect(tag) {
  return JSON.parse(run('docker', ['image', 'inspect', tag]).stdout)[0]
}

/** Repo paths that must exist before staging (the workspace must be built). */
const REQUIRED_BUILD_OUTPUTS = [
  'apps/cli/lib/bin.js',
  'apps/web/dist/index.html',
  'packages/bundle/enterprise-server/lib/startup.js',
  'packages/bundle/web-app/lib/index.js',
  'packages/host/enterprise-server/lib/index.js',
  'packages/host/enterprise-server/static/index.html',
  'packages/host/webserver/lib/index.js',
  'vendor/group/lib/index.js',
]

/** Workspace members the pnpm install resolution needs in the context. */
const CONTEXT_ENTRIES = [
  'package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml',
  'patches', 'vendor', 'packages', 'apps', 'native', 'benchmarks', 'website', 'python',
]

/** Files this script manages inside the bundle directory. */
const BUNDLE_FILES = [
  'docker-compose.yml', 'nginx-harness.jz.conf', 'enterprise-server.env', 'load-and-deploy.sh',
]

function stageContext(nodeImageDigest) {
  const contextDir = join(HERE, '.docker-context')
  rmSync(contextDir, { recursive: true, force: true })
  mkdirSync(contextDir, { recursive: true })
  for (const entry of CONTEXT_ENTRIES) {
    const from = join(REPO, entry)
    if (!existsSync(from)) die(`workspace entry missing: ${entry}`)
    const to = join(contextDir, entry)
    if (statSync(from).isDirectory()) {
      cpSync(from, to, {
        recursive: true,
        dereference: false,
        filter: (src) => {
          const rel = relative(REPO, src).replaceAll('\\', '/')
          return !/(^|\/)node_modules(\/|$)/.test(rel) && !/(^|\/)\.tsbuildinfo$/.test(rel)
        },
      })
    } else {
      cpSync(from, to)
    }
  }
  const dockerfile = readFileSync(join(HERE, 'Dockerfile'), 'utf8')
    .replaceAll('NODE_IMAGE_DIGEST_PLACEHOLDER', nodeImageDigest)
  writeFileSync(join(contextDir, 'Dockerfile'), dockerfile)
  cpSync(join(HERE, 'docker-entrypoint.mjs'), join(contextDir, 'docker-entrypoint.mjs'))
  cpSync(join(HERE, 'register-client-key.mjs'), join(contextDir, 'register-client-key.mjs'))
  return contextDir
}

function sha256File(path) {
  const hash = createHash('sha256')
  hash.update(readFileSync(path))
  return hash.digest('hex')
}

function listFilesRecursively(root, prefix = '') {
  const out = []
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) out.push(...listFilesRecursively(root, rel))
    else if (entry.isFile()) out.push(rel)
  }
  return out
}

// ---------------------------------------------------------------- run
log(`repository root: ${REPO}`)
log(`bundle directory: ${BUNDLE_DIR}`)

for (const output of REQUIRED_BUILD_OUTPUTS) {
  if (!existsSync(join(REPO, output))) die(`build output missing: ${output} — run the workspace build first`)
}
for (const file of ['Dockerfile', 'docker-entrypoint.mjs', 'docker-compose.yml', 'nginx-harness.jz.conf', 'enterprise-server.env', 'load-and-deploy.sh', 'register-client-key.mjs']) {
  if (!existsSync(join(HERE, file))) die(`deploy asset missing: ${file}`)
}
if (!existsSync(BUNDLE_DIR)) die(`bundle directory does not exist: ${BUNDLE_DIR}`)

// Base image pull + digest recording.
log(`pulling ${PLATFORM} base image node:24-slim`)
run('docker', ['pull', '--platform', PLATFORM, 'node:24-slim'])
const nodeImage = inspect('node:24-slim')
const nodeDigest = nodeImage.RepoDigests?.[0]
if (nodeDigest === undefined) die('node:24-slim has no RepoDigest to pin')
// RepoDigests look like "node@sha256:<hex>"; the Dockerfile needs
// "node:24-slim@sha256:<hex>".
const nodeImagePin = nodeDigest.split('@')[1] ?? nodeDigest
log(`pinned base digest: ${nodeImagePin}`)

// Stage context and build the server image.
const contextDir = stageContext(nodeImagePin)
log(`docker build ${SERVER_TAG} (${PLATFORM}) from staged context`)
run('docker', ['build', '--platform', PLATFORM, '-t', SERVER_TAG, '-f', join(contextDir, 'Dockerfile'), contextDir], { stdio: 'inherit' })
rmSync(contextDir, { recursive: true, force: true })

const serverImage = inspect(SERVER_TAG)
if (!serverImage.Architecture || serverImage.Architecture !== 'amd64' || serverImage.Os !== 'linux') {
  die(`${SERVER_TAG} is not linux/amd64`)
}

// Reverse proxy image.
log(`pulling ${PLATFORM} ${NGINX_TAG}`)
run('docker', ['pull', '--platform', PLATFORM, NGINX_TAG])
const nginxImage = inspect(NGINX_TAG)

// Export images into the bundle.
const imagesDir = join(BUNDLE_DIR, 'images')
mkdirSync(imagesDir, { recursive: true })
const serverTar = join(imagesDir, 'dsh-enterprise-server-0.1.1-amd64.tar')
const nginxTar = join(imagesDir, 'nginx-stable-alpine-amd64.tar')
for (const old of [serverTar, nginxTar]) rmSync(old, { force: true })
log(`docker save ${SERVER_TAG} -> ${relative(BUNDLE_DIR, serverTar)}`)
run('docker', ['save', '-o', serverTar, SERVER_TAG])
log(`docker save ${NGINX_TAG} -> ${relative(BUNDLE_DIR, nginxTar)}`)
run('docker', ['save', '-o', nginxTar, NGINX_TAG])

// Copy compose stack files into the bundle.
for (const file of BUNDLE_FILES) {
  cpSync(join(HERE, file), join(BUNDLE_DIR, file))
}

// Image manifest with exact tags, digests, and tar sizes.
const manifest = {
  bundle: 'enterprise-server-deploy-harness.jz',
  builtAt: new Date().toISOString(),
  platform: PLATFORM,
  proxy: 'nginx:stable-alpine (TLS termination on 443, SSE unbuffered)',
  images: [
    {
      tag: SERVER_TAG,
      imageId: serverImage.Id,
      repoDigests: serverImage.RepoDigests ?? [],
      base: { image: 'node:24-slim', repoDigest: nodeImagePin },
      tar: relative(BUNDLE_DIR, serverTar).replaceAll('\\', '/'),
      tarBytes: statSync(serverTar).size,
      tarSha256: sha256File(serverTar),
    },
    {
      tag: NGINX_TAG,
      imageId: nginxImage.Id,
      repoDigests: nginxImage.RepoDigests ?? [],
      tar: relative(BUNDLE_DIR, nginxTar).replaceAll('\\', '/'),
      tarBytes: statSync(nginxTar).size,
      tarSha256: sha256File(nginxTar),
    },
  ],
}
writeFileSync(join(BUNDLE_DIR, 'IMAGES_MANIFEST.json'), `${JSON.stringify(manifest, null, 2)}\n`)

// Integrity manifest over every bundle file (this script's own outputs plus
// the preserved pairing material). SHA256SUMS.txt itself is excluded.
const checksums = listFilesRecursively(BUNDLE_DIR)
  .filter(file => file !== 'SHA256SUMS.txt')
  .sort()
  .map(file => `${sha256File(join(BUNDLE_DIR, file))}  ${file}`)
writeFileSync(join(BUNDLE_DIR, 'SHA256SUMS.txt'), `${checksums.join('\n')}\n`)

log(`bundle written: ${BUNDLE_DIR}`)
log(`  ${relative(BUNDLE_DIR, serverTar)}: ${(statSync(serverTar).size / 1024 / 1024).toFixed(1)} MiB`)
log(`  ${relative(BUNDLE_DIR, nginxTar)}: ${(statSync(nginxTar).size / 1024 / 1024).toFixed(1)} MiB`)
log(`  SHA256SUMS.txt covers ${checksums.length} files`)
log('done - deploy with load-and-deploy.sh on the target server (fully offline)')
