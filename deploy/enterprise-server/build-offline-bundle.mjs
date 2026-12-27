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
 *  3. Builds dsh-enterprise-server:0.2.1-offline (linux/amd64).
 *  4. Pulls nginx:stable-alpine (linux/amd64) and records both images' exact
 *     tags/digests/sizes in IMAGES_MANIFEST.json.
 *  5. Exports both runtime images into <bundle>/images/*.tar.
 *  6. Copies the compose/nginx/env/deploy/register-client-key.mjs files into
 *     <bundle> and renders README-服务端部署与配对指南.md.
 *  7. Strips any legacy root CA private key (`ca.key` / `*.ca.key`) out of the
 *     server deployment bundle into a private quarantine directory and writes
 *     SHA256SUMS.txt covering every remaining bundle file (tars, configs,
 *     certs, scripts, manifest).
 *
 * Existing pairing material in the bundle (ca.pem, server.crt, server.key,
 * client-embed-metadata.json, Corefile.harness.jz,
 * dnsmasq-harness.jz.conf) is preserved.
 * `ca.key` is the offline root CA private key and MUST NEVER be distributed in
 * the server deployment bundle or listed in SHA256SUMS.txt; the server bundle
 * only needs ca.pem (public CA certificate) and its own server.crt/server.key.
 *
 * Usage (from the repository root, workspace already built):
 *   node deploy/enterprise-server/build-offline-bundle.mjs \
 *     --bundle "/path/to/enterprise-server-deploy-harness.jz"
 */

import { spawnSync } from 'node:child_process'
import { chmodSync, closeSync, cpSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertNoSymlinkInAncestors, preparePluginSeed, verifyPluginSeed } from './prepare-plugin-seed.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '../..')
const SERVER_VERSION = '0.2.1'
const SERVER_TAG = 'dsh-enterprise-server:0.2.1-offline'
const NGINX_TAG = 'nginx:stable-alpine'
const PLATFORM = 'linux/amd64'

/** Bundle file basenames that must never be distributed with the server package. */
export const FORBIDDEN_BUNDLE_FILES = new Set(['ca.key'])

const FORBIDDEN_CA_KEY_PATTERN = /^(?:(?:.+\.)?ca\.key(?:\.pem)?|ca[-_]?key\.pem|ca_private\.key|(?:root|intermediate)[-_]?ca(?:[-_]?key\.pem|\.key(?:\.pem)?)|.+\.(?:p12|pfx|p8|jks))$/i
const STALE_SERVER_IMAGE_TAR_PATTERN = /^dsh-enterprise-server-.+-amd64\.tar$/u

/** Return true when a bundle path looks like a root CA private key or PKCS#12/PFX container. */
export function isForbiddenBundleFile(relPath) {
  return FORBIDDEN_CA_KEY_PATTERN.test(basename(relPath))
}

/**
 * Remove stale `dsh-enterprise-server-*-amd64.tar` archives from `imagesDir`
 * while keeping `activeFilename`, `nginx-stable-alpine-amd64.tar`, and any
 * unrelated files intact.
 *
 * @param {string} imagesDir - Absolute path to `<bundle>/images`.
 * @param {string} activeFilename - Current server tar basename to preserve.
 * @returns {string[]} Sorted basenames of stale tar files removed.
 */
export function pruneStaleServerImageTars(imagesDir, activeFilename) {
  if (!existsSync(imagesDir)) return []
  const removed = []
  for (const entry of readdirSync(imagesDir).sort()) {
    if (entry === activeFilename || !STALE_SERVER_IMAGE_TAR_PATTERN.test(entry)) continue
    rmSync(join(imagesDir, entry), { force: true })
    removed.push(entry)
  }
  return removed
}

function log(message) {
  console.log(`[build-offline-bundle] ${message}`)
}

function die(message) {
  console.error(`[build-offline-bundle] ERROR: ${message}`)
  process.exit(1)
}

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
  'packages/host/enterprise-server/portal-static/index.html',
  'packages/host/webserver/lib/index.js',
  'vendor/group/lib/index.js',
]

/** Workspace members the pnpm install resolution needs in the context. */
const CONTEXT_ENTRIES = [
  'package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml',
  'patches', 'vendor', 'packages', 'apps', 'native', 'benchmarks', 'website', 'python',
]

/** Files this script manages inside the bundle directory. */
export const BUNDLE_FILES = [
  'docker-compose.yml', 'nginx-harness.jz.conf', 'enterprise-server.env', 'load-and-deploy.sh', 'register-client-key.mjs',
]

/** Render the Chinese offline deployment README from the tracked template. */
export function renderBundleReadme(version = SERVER_VERSION) {
  return readFileSync(join(HERE, 'bundle-readme.zh.tmpl'), 'utf8').replaceAll('{{SERVER_VERSION}}', version)
}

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
          if (isForbiddenBundleFile(rel)) return false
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
  const buffer = Buffer.allocUnsafe(4 * 1024 * 1024)
  const fd = openSync(path, 'r')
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

function listFilesRecursively(root, prefix = '', options = {}) {
  const skipData = options.skipData === true
  const skipDownloads = options.skipDownloads === true
  const out = []
  for (const entry of readdirSync(join(root, prefix))) {
    if (/[\r\n]/.test(entry)) {
      throw new Error(`Refusing to package bundle: filename contains CR/LF character: ${JSON.stringify(entry)}`)
    }
    const rel = prefix === '' ? entry : `${prefix}/${entry}`
    if (/[\r\n]/.test(rel)) {
      throw new Error(`Refusing to package bundle: path contains CR/LF character: ${JSON.stringify(rel)}`)
    }
    if (skipData && (rel === 'data' || rel.startsWith('data/'))) continue
    if (skipDownloads && rel.startsWith('downloads/') && rel !== 'downloads/README.txt') continue
    const info = lstatSync(join(root, rel))
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing to package bundle: symbolic link not allowed: ${rel}`)
    }
    if (info.isDirectory()) out.push(...listFilesRecursively(root, rel, options))
    else if (info.isFile()) out.push(rel)
  }
  return out
}

/**
 * Quarantine forbidden CA private keys out of a bundle directory and write SHA256SUMS.txt.
 *
 * Any legacy `ca.key` or `*.ca.key` found inside the bundle is moved to a private quarantine
 * directory outside the bundle (mode 0600). If it cannot be moved, the function throws so the
 * bundle build/deploy aborts rather than distributing a root CA private key.
 *
 * @param {string} bundleDir - Absolute bundle directory path.
 * @param {{ quarantineDir?: string, logger?: (message: string) => void }} [options] - Optional quarantine destination and logger.
 * @returns {string[]} Sorted bundle-relative files included in SHA256SUMS.txt.
 */
export function sanitizeAndWriteBundleChecksums(bundleDir, options = {}) {
  const logger = options.logger ?? (() => {})
  // Exclude runtime `data/` and host-mounted `downloads/*` (except README.txt)
  // to stay strictly aligned with `load-and-deploy.sh`.
  const scanOptions = { skipData: true, skipDownloads: true }
  const forbidden = listFilesRecursively(bundleDir, '', scanOptions).filter(isForbiddenBundleFile)
  if (forbidden.length > 0) {
    const quarantineDir = options.quarantineDir ?? resolve(bundleDir, '..', `.quarantined-ca-keys-${basename(bundleDir)}`)
    try {
      mkdirSync(quarantineDir, { recursive: true, mode: 0o700 })
      chmodSync(quarantineDir, 0o700)
      for (const rel of forbidden) {
        const source = join(bundleDir, rel)
        const destination = join(quarantineDir, rel)
        mkdirSync(dirname(destination), { recursive: true, mode: 0o700 })
        renameSync(source, destination)
        chmodSync(destination, 0o600)
        logger(`WARNING: removed forbidden CA private key from server bundle: ${rel} -> ${destination}`)
      }
    } catch (error) {
      throw new Error(`Refusing to package bundle: failed to quarantine CA private key (${error instanceof Error ? error.message : String(error)})`)
    }
  }

  // Intentionally includes every file under `images/` and `plugin-seed/`
  // (checked for symlinks and forbidden CA keys above, hashed into SHA256SUMS.txt).
  const files = listFilesRecursively(bundleDir, '', scanOptions)
    .filter(file => file !== 'SHA256SUMS.txt')
    .filter(file => !isForbiddenBundleFile(file))
    .filter(file => !file.startsWith('data/'))
    .filter(file => file === 'downloads/README.txt' || !file.startsWith('downloads/'))
    .sort()
  const checksums = files.map(file => `${sha256File(join(bundleDir, file))}  ${file}`)
  writeFileSync(join(bundleDir, 'SHA256SUMS.txt'), `${checksums.join('\n')}\n`)
  return files
}

const EMPTY_PLUGIN_SEED_README = `插件市场种子目录占位说明 / Plugin market seed placeholder
============================================================

本部署包在构建时启用了 --allow-empty-plugin-seed，未内置离线插件种子。

1. 部署启动后，管理员可登录管理后台「插件市场」（https://harness.jz/admin/plugin-market），
   直接通过分片上传功能上传插件 .tgz（支持 154 MiB+ 离线语音插件）及独立 Skills 归档。

2. 如需预置种子，也可在构建离线包前使用 prepare-plugin-seed.mjs 生成标准 plugin-seed/
   目录，或向 build-offline-bundle.mjs 传入 --plugin-seed / --plugin-seed-source。

3. 本目录下的全部文件均参与 SHA256SUMS.txt 完整性校验，严禁放入符号链接或根 CA 私钥。
`

function parseBundleArgs(argv) {
  const opts = {
    allowEmptyPluginSeed: false,
  }
  const positionals = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--allow-empty-plugin-seed') {
      opts.allowEmptyPluginSeed = true
      continue
    }
    const readValue = (flag) => {
      if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1)
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) {
        throw new Error(`option ${flag} requires a value`)
      }
      i += 1
      return next
    }
    if (arg === '--bundle' || arg.startsWith('--bundle=')) {
      opts.bundleDir = readValue('--bundle')
      continue
    }
    if (arg === '--plugin-seed' || arg.startsWith('--plugin-seed=')) {
      opts.pluginSeedDir = readValue('--plugin-seed')
      continue
    }
    if (arg === '--plugin-seed-source' || arg.startsWith('--plugin-seed-source=')) {
      opts.pluginSeedSource = readValue('--plugin-seed-source')
      continue
    }
    if (arg.startsWith('--')) {
      throw new Error(`unknown option: ${arg}`)
    }
    positionals.push(arg)
  }
  opts.positionalBundle = positionals[0]
  return opts
}

/**
 * Populate and verify `<bundleDir>/plugin-seed/` according to CLI options.
 * Preserves an existing verified seed when no override flag is supplied.
 */
export async function assemblePluginSeed(bundleDir, options = {}) {
  const logger = options.logger ?? (() => {})
  const targetDir = join(bundleDir, 'plugin-seed')
  assertNoSymlinkInAncestors(targetDir)

  if (options.pluginSeedDir && options.pluginSeedSource) {
    throw new Error('Specify only one of --plugin-seed or --plugin-seed-source')
  }

  if (options.pluginSeedDir) {
    const sourceSeed = assertNoSymlinkInAncestors(options.pluginSeedDir)
    logger(`verifying provided plugin-seed: ${sourceSeed}`)
    verifyPluginSeed(sourceSeed, { logger })
    if (existsSync(targetDir)) {
      const targetInfo = lstatSync(targetDir)
      if (targetInfo.isSymbolicLink()) throw new Error(`Refusing symbolic link at ${targetDir}`)
      rmSync(targetDir, { recursive: true, force: true })
    }
    cpSync(sourceSeed, targetDir, { recursive: true, dereference: false })
    const summary = verifyPluginSeed(targetDir, { logger })
    return { mode: 'copied-seed', ...summary }
  }

  if (options.pluginSeedSource) {
    const sourcePath = assertNoSymlinkInAncestors(options.pluginSeedSource)
    if (!existsSync(sourcePath)) {
      throw new Error(`--plugin-seed-source does not exist: ${sourcePath}`)
    }
    const srcInfo = lstatSync(sourcePath)
    if (srcInfo.isSymbolicLink()) {
      throw new Error(`Refusing symbolic link --plugin-seed-source: ${sourcePath}`)
    }
    logger(`preparing plugin-seed from source: ${sourcePath}`)
    const summary = srcInfo.isDirectory()
      ? await preparePluginSeed({ outputDir: targetDir, warehouseDir: sourcePath, replace: true, logger })
      : await preparePluginSeed({ outputDir: targetDir, warehouseTar: sourcePath, replace: true, logger })
    return { mode: 'prepared-from-source', ...summary }
  }

  if (existsSync(join(targetDir, 'SEED_MANIFEST.json'))) {
    logger(`preserving existing verified plugin-seed: ${targetDir}`)
    const summary = verifyPluginSeed(targetDir, { logger })
    return { mode: 'preserved-existing', ...summary }
  }

  if (options.allowEmptyPluginSeed) {
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(join(targetDir, 'README.txt'), EMPTY_PLUGIN_SEED_README, 'utf8')
    logger('created empty plugin-seed/README.txt placeholder (--allow-empty-plugin-seed)')
    return { mode: 'empty-placeholder', outputDir: targetDir, plugins: 0, npmTarballs: 0, skills: 0, skillPackages: 0 }
  }

  throw new Error(
    'No plugin-seed found. Pass --plugin-seed <dir>, --plugin-seed-source <dir-or-tar>, '
    + 'or --allow-empty-plugin-seed.',
  )
}

async function main() {
  const cli = parseBundleArgs(process.argv.slice(2))
  const rawBundleDir = cli.bundleDir ?? cli.positionalBundle ?? process.env.DSH_ENTERPRISE_BUNDLE_DIR?.trim()
  if (!rawBundleDir) {
    die('Missing bundle directory. Pass --bundle <dir> or set DSH_ENTERPRISE_BUNDLE_DIR.')
  }
  const BUNDLE_DIR = resolve(rawBundleDir)

  // ---------------------------------------------------------------- run
  log(`repository root: ${REPO}`)
  log(`bundle directory: ${BUNDLE_DIR}`)

  for (const output of REQUIRED_BUILD_OUTPUTS) {
    if (!existsSync(join(REPO, output))) die(`build output missing: ${output} — run the workspace build first`)
  }
  for (const file of ['Dockerfile', 'docker-entrypoint.mjs', 'docker-compose.yml', 'nginx-harness.jz.conf', 'enterprise-server.env', 'load-and-deploy.sh', 'register-client-key.mjs', 'prepare-plugin-seed.mjs', 'bundle-readme.zh.tmpl']) {
    if (!existsSync(join(HERE, file))) die(`deploy asset missing: ${file}`)
  }
  if (!existsSync(BUNDLE_DIR)) die(`bundle directory does not exist: ${BUNDLE_DIR}`)

  // Assemble or validate plugin-seed/ BEFORE building Docker images so bad
  // seed paths fail fast.
  const pluginSeedSummary = await assemblePluginSeed(BUNDLE_DIR, {
    pluginSeedDir: cli.pluginSeedDir,
    pluginSeedSource: cli.pluginSeedSource,
    allowEmptyPluginSeed: cli.allowEmptyPluginSeed,
    logger: log,
  })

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
  const serverTar = join(imagesDir, 'dsh-enterprise-server-0.2.1-amd64.tar')
  const nginxTar = join(imagesDir, 'nginx-stable-alpine-amd64.tar')
  for (const stale of pruneStaleServerImageTars(imagesDir, basename(serverTar))) {
    log(`removed stale server image tar: images/${stale}`)
  }
  for (const old of [serverTar, nginxTar]) rmSync(old, { force: true })
  log(`docker save ${SERVER_TAG} -> ${relative(BUNDLE_DIR, serverTar)}`)
  run('docker', ['save', '-o', serverTar, SERVER_TAG])
  log(`docker save ${NGINX_TAG} -> ${relative(BUNDLE_DIR, nginxTar)}`)
  run('docker', ['save', '-o', nginxTar, NGINX_TAG])

  // Copy compose stack files into the bundle.
  for (const file of BUNDLE_FILES) {
    cpSync(join(HERE, file), join(BUNDLE_DIR, file))
  }
  writeFileSync(join(BUNDLE_DIR, 'README-服务端部署与配对指南.md'), renderBundleReadme())

  // Host-mounted client installers: README only, never the large packages.
  const DOWNLOADS_README = `客户端安装包挂载目录 / Client installer mount directory
============================================================

1. 把 6 个客户端安装包原名放入本目录，文件名须符合以下模式：
   jz-harness_*_amd64.deb
   jz-harness-*-x86_64.AppImage.tar.gz
   jz-harness_*_arm64.deb
   jz-harness-*-arm64.AppImage.tar.gz
   jizai-harness-windows-*-setup-x64.exe
   jizai-harness-windows-*-portable-x64.zip
   推荐使用 jizai-harness-windows-* 文件名；若放入历史 jizai-harness-win7-* 文件，
   服务端也会自动对外归一化为 jizai-harness-windows-*，不会暴露旧命名。

2. 放入或替换文件后，刷新门户即可自动识别，无需重启容器；同一平台存在多个修订版时，
   自动选用修订号最大的文件。

3. 可选的 manifest.json 可固定 filename、填写期望 sha256 进行校验，或使用 hidden: true 下架。

4. 本目录不参与 SHA256SUMS.txt 校验（仅 README.txt 除外）；安装包校验和以门户页面和
   发行记录为准。
`
  const downloadsDir = join(BUNDLE_DIR, 'downloads')
  mkdirSync(downloadsDir, { recursive: true })
  writeFileSync(join(downloadsDir, 'README.txt'), DOWNLOADS_README)

  // Image manifest with exact tags, digests, and tar sizes.
  const manifest = {
    bundle: 'enterprise-server-deploy-harness.jz',
    builtAt: new Date().toISOString(),
    platform: PLATFORM,
    proxy: 'nginx:stable-alpine (TLS termination on 443, SSE unbuffered)',
    pluginSeed: {
      mode: pluginSeedSummary.mode,
      plugins: pluginSeedSummary.plugins,
      npmTarballs: pluginSeedSummary.npmTarballs,
      skills: pluginSeedSummary.skills,
      skillPackages: pluginSeedSummary.skillPackages,
    },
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

  // Integrity manifest over every remaining bundle file (this script's own outputs plus
  // the preserved public pairing material). Never includes forbidden CA private keys.
  const checksumFiles = sanitizeAndWriteBundleChecksums(BUNDLE_DIR, { logger: log })

  log(`bundle written: ${BUNDLE_DIR}`)
  log(`  ${relative(BUNDLE_DIR, serverTar)}: ${(statSync(serverTar).size / 1024 / 1024).toFixed(1)} MiB`)
  log(`  ${relative(BUNDLE_DIR, nginxTar)}: ${(statSync(nginxTar).size / 1024 / 1024).toFixed(1)} MiB`)
  log(`  SHA256SUMS.txt covers ${checksumFiles.length} files`)
  log('done - deploy with load-and-deploy.sh on the target server (fully offline)')
}

const entrypoint = process.argv[1]
if (entrypoint !== undefined && resolve(entrypoint) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    die(error instanceof Error ? error.message : String(error))
  })
}
