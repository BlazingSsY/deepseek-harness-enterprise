/** Offline deployment bundle hygiene and container hardening assertions (temp fixtures only). */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeAll, describe, expect, it, vi, type TestContext } from 'vitest'
import { createTrustedProxyMatcher } from '../src/http/auth-routes.ts'
interface BundleModule {
  BUNDLE_FILES: string[]
  FORBIDDEN_BUNDLE_FILES: Set<string>
  isForbiddenBundleFile: (relPath: string) => boolean
  pruneStaleServerImageTars: (imagesDir: string, activeFilename: string) => string[]
  renderBundleReadme: (version?: string) => string
  sanitizeAndWriteBundleChecksums: (
    bundleDir: string,
    options?: { quarantineDir?: string; logger?: (message: string) => void },
  ) => string[]
  assemblePluginSeed: (
    bundleDir: string,
    options?: {
      pluginSeedDir?: string
      pluginSeedSource?: string
      allowEmptyPluginSeed?: boolean
      logger?: (message: string) => void
    },
  ) => Promise<{
    mode: string
    outputDir: string
    plugins: number
    npmTarballs: number
    skills: number
    skillPackages: number
  }>
}

interface HealthcheckDropDeps {
  canDropPrivileges?: boolean
  initgroups?: (group: string, gid: number) => void
  setgid?: (gid: number) => void
  setuid?: (uid: number) => void
  fail?: () => void
}

interface EntrypointFsOps {
  lstatSync: (path: string) => { isSymbolicLink: () => boolean; isDirectory: () => boolean; isFile: () => boolean }
  chownSync: (path: string, uid: number, gid: number) => void
  chmodSync: (path: string, mode: number) => void
  readdirSync: (path: string) => string[]
}

interface EntrypointModule {
  RUNTIME_CERT_DIR: string
  ensureRuntimeCertDir: (dirPath?: string, uid?: number, gid?: number) => string
  prepareStateDir: (dataDir: string) => void
  migrateStateOwnership: (dataDir: string, dbPath: string, uid: number, gid: number, ops?: EntrypointFsOps) => void
  bridgeTlsFile: (
    sourcePath: string,
    targetName: string,
    mode: number,
    uid: number,
    gid: number,
    runtimeCertDir?: string,
  ) => string | undefined
  dropHealthcheckPrivilegesIfRoot: (deps?: HealthcheckDropDeps) => boolean
}

let bundleModule: BundleModule
let entrypointModule: EntrypointModule

beforeAll(async () => {
  const bundlePath = '../../../../deploy/enterprise-server/build-offline-bundle.mjs'
  const entrypointPath = '../../../../deploy/enterprise-server/docker-entrypoint.mjs'
  bundleModule = await import(bundlePath) as BundleModule
  entrypointModule = await import(entrypointPath) as EntrypointModule
})

const deployDir = fileURLToPath(new URL('../../../../deploy/enterprise-server/', import.meta.url))
const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempParent(): string {
  const parent = mkdtempSync(join(tmpdir(), 'dsh-offline-bundle-'))
  tempDirs.push(parent)
  return parent
}

function createBundle(parent: string, name = 'bundle'): string {
  const bundleDir = join(parent, name)
  mkdirSync(join(bundleDir, 'nested'), { recursive: true })
  mkdirSync(join(bundleDir, 'downloads'), { recursive: true })
  writeFileSync(join(bundleDir, 'ca.pem'), 'PUBLIC CA CERT\n')
  writeFileSync(join(bundleDir, 'server.crt'), 'SERVER CERT\n')
  writeFileSync(join(bundleDir, 'server.key'), 'SERVER KEY\n')
  writeFileSync(join(bundleDir, 'docker-compose.yml'), 'services: {}\n')
  writeFileSync(join(bundleDir, 'downloads', 'README.txt'), 'readme\n')
  writeFileSync(join(bundleDir, 'downloads', 'client-installer.bin'), 'large package\n')
  writeFileSync(join(bundleDir, 'ca.key'), 'ROOT CA PRIVATE KEY\n')
  writeFileSync(join(bundleDir, 'nested', 'legacy.ca.key'), 'LEGACY CA PRIVATE KEY\n')
  return bundleDir
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function createDirectoryLink(target: string, linkPath: string): void {
  symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
}

function detectRejectShell(): string | undefined {
  const probeArgs = ['-c', 'set -euo pipefail; IFS= read -r -d "" x < <(printf "ok\\0"); [ "$x" = ok ]']
  for (const shell of ['dash', 'sh', 'bash']) {
    const probe = spawnSync(shell, probeArgs, { encoding: 'utf8' })
    if (probe.status === 0) return shell
  }
  return undefined
}

describe('offline bundle ca.key hygiene', () => {
  it('quarantines ca.key and *.ca.key outside the bundle and excludes them from SHA256SUMS.txt', () => {
    const parent = makeTempParent()
    const bundleDir = createBundle(parent)
    const quarantineDir = join(parent, 'quarantine')
    const logs: string[] = []

    const files = bundleModule.sanitizeAndWriteBundleChecksums(bundleDir, {
      quarantineDir,
      logger: (message: string) => { logs.push(message) },
    })

    expect(bundleModule.FORBIDDEN_BUNDLE_FILES.has('ca.key')).toBe(true)
    expect(existsSync(join(bundleDir, 'ca.key'))).toBe(false)
    expect(existsSync(join(bundleDir, 'nested', 'legacy.ca.key'))).toBe(false)
    expect(readFileSync(join(quarantineDir, 'ca.key'), 'utf8')).toBe('ROOT CA PRIVATE KEY\n')
    expect(readFileSync(join(quarantineDir, 'nested', 'legacy.ca.key'), 'utf8')).toBe('LEGACY CA PRIVATE KEY\n')
    expect(logs.filter(line => line.includes('WARNING'))).toHaveLength(2)

    const checksumsText = readFileSync(join(bundleDir, 'SHA256SUMS.txt'), 'utf8')
    const lines = checksumsText.trim().split('\n')
    expect(lines.some(line => /(^|\/)ca\.key$|\.ca\.key$/u.test(line))).toBe(false)
    expect(lines).toContain(`${sha256('SERVER KEY\n')}  server.key`)
    expect(lines).toContain(`${sha256('PUBLIC CA CERT\n')}  ca.pem`)
    expect(lines).toContain(`${sha256('SERVER CERT\n')}  server.crt`)
    expect(lines).toContain(`${sha256('readme\n')}  downloads/README.txt`)
    expect(lines.some(line => line.includes('client-installer.bin'))).toBe(false)
    expect(lines.some(line => line.includes('SHA256SUMS.txt'))).toBe(false)
    expect(files).toContain('ca.pem')
    expect(files).not.toContain('ca.key')
  })

  it('uses the default sibling quarantine directory and no-op logger when options are omitted', () => {
    const parent = makeTempParent()
    const bundleDir = createBundle(parent, 'prod-bundle')
    bundleModule.sanitizeAndWriteBundleChecksums(bundleDir)
    const defaultQuarantine = join(parent, '.quarantined-ca-keys-prod-bundle')
    expect(existsSync(join(bundleDir, 'ca.key'))).toBe(false)
    expect(existsSync(join(defaultQuarantine, 'ca.key'))).toBe(true)
  })

  it('works on a clean bundle without creating a quarantine directory', () => {
    const parent = makeTempParent()
    const bundleDir = join(parent, 'clean')
    mkdirSync(bundleDir, { recursive: true })
    writeFileSync(join(bundleDir, 'ca.pem'), 'PUBLIC CA CERT\n')
    writeFileSync(join(bundleDir, 'server.key'), 'SERVER KEY\n')
    const files = bundleModule.sanitizeAndWriteBundleChecksums(bundleDir)
    expect(files).toEqual(['ca.pem', 'server.key'])
    expect(existsSync(join(parent, '.quarantined-ca-keys-clean'))).toBe(false)
  })

  it('refuses to continue when the CA private key cannot be moved out of the bundle', () => {
    const parent = makeTempParent()
    const bundleDir = createBundle(parent)
    const blockingFile = join(parent, 'not-a-directory')
    writeFileSync(blockingFile, 'block')
    expect(() => bundleModule.sanitizeAndWriteBundleChecksums(bundleDir, { quarantineDir: blockingFile }))
      .toThrow(/failed to quarantine CA private key/u)
    expect(existsSync(join(bundleDir, 'ca.key'))).toBe(true)
  })
})

describe('offline container hardening assets', () => {
  it('Dockerfile keeps root entrypoint for smooth migration, makes /app readable, and uses unprivileged healthcheck', () => {
    const dockerfile = readFileSync(join(deployDir, 'Dockerfile'), 'utf8')
    expect(dockerfile).toContain('ENTRYPOINT ["node", "/app/docker-entrypoint.mjs"]')
    expect(dockerfile).not.toMatch(/^\s*USER\s+node\s*$/mu)
    expect(dockerfile).toContain('chmod -R a+rX /app')
    expect(dockerfile).toContain('docker-entrypoint.mjs --healthcheck')
    expect(dockerfile).toContain('VOLUME /var/lib/dsh-enterprise')
  })

  it('docker-entrypoint migrates ownership to 1000:1000, bridges TLS files, drops privileges, and kills on shutdown timeout', () => {
    const entrypoint = readFileSync(join(deployDir, 'docker-entrypoint.mjs'), 'utf8')
    expect(entrypoint).toContain('const NODE_UID = 1000')
    expect(entrypoint).toContain('const NODE_GID = 1000')
    expect(entrypoint).toContain('chownSync(target, uid, gid)')
    expect(entrypoint).toContain("const downloadsDir = join(dataDir, 'downloads')")
    expect(entrypoint).toContain("error.code === 'EROFS'")
    expect(entrypoint).toContain('chmodSync(dbPath, 0o600)')
    expect(entrypoint).toContain('lstatSync(dbPath)')
    expect(entrypoint).not.toContain('existsSync(dbPath)')
    expect(entrypoint).toContain("bridgeTlsFile(keySource, 'server.key', 0o400, uid, gid)")
    expect(entrypoint).toContain("const RUNTIME_CERT_DIR = '/run/dsh-runtime-certs'")
    expect(entrypoint).toContain('dropHealthcheckPrivilegesIfRoot')
    expect(entrypoint).toContain('constants.O_NOFOLLOW')
    expect(entrypoint).toContain('bridgeRuntimeTlsMaterial')
    expect(entrypoint).toContain('ensureRuntimeCertDir')
    expect(entrypoint).toContain('isSymbolicLink()')
    expect(entrypoint).toContain("process.env['DSH_ENTERPRISE_TLS_KEY']")
    expect(entrypoint).toContain('process.initgroups(NODE_GROUP_NAME, gid)')
    expect(entrypoint).toContain('process.setgid(gid)')
    expect(entrypoint).toContain('process.setuid(uid)')
    expect(entrypoint).toContain('spawnOptions.uid = NODE_UID')
    expect(entrypoint).toContain('spawnOptions.gid = NODE_GID')
    expect(entrypoint).toContain('const STOP_GRACE_MS = 10_000')
    expect(entrypoint).toContain("child.kill('SIGKILL')")
    expect(entrypoint).toContain('--healthcheck')
    expect(entrypoint).toContain("process.argv.includes('--healthcheck')")
  })

  it('docker-compose enables init: true, disables new privileges, and has no hardcoded user override', () => {
    const compose = readFileSync(join(deployDir, 'docker-compose.yml'), 'utf8')
    expect(compose).toMatch(/^\s+init:\s*true\s*$/mu)
    expect(compose).not.toMatch(/^\s+user:\s*/mu)
    expect(compose).toContain('no-new-privileges:true')
    expect(compose.match(/no-new-privileges:true/gu)).toHaveLength(2)
  })

  it('docker-compose pins nginx inside the dsh-intranet subnet and trusts only that proxy IP', () => {
    const compose = readFileSync(join(deployDir, 'docker-compose.yml'), 'utf8')
    const enterpriseStart = compose.indexOf('\n  enterprise-server:')
    const nginxStart = compose.indexOf('\n  nginx:')
    const networksStart = compose.indexOf('\nnetworks:')
    expect(enterpriseStart).toBeGreaterThanOrEqual(0)
    expect(nginxStart).toBeGreaterThan(enterpriseStart)
    expect(networksStart).toBeGreaterThan(nginxStart)
    const enterpriseBlock = compose.slice(enterpriseStart, nginxStart)
    const nginxBlock = compose.slice(nginxStart, networksStart)
    const networkBlock = compose.slice(networksStart)
    const trustedMatch = /\n\s+DSH_TRUSTED_PROXY_IPS:\s*"\$\{DSH_TRUSTED_PROXY_IPS:-([^}"]+)\}"/u.exec(enterpriseBlock)
    const nginxIpMatch = /\n\s+ipv4_address:\s*"\$\{DSH_NGINX_INTRANET_IP:-([^}"]+)\}"/u.exec(nginxBlock)
    const subnetMatch = /\n\s+- subnet:\s*"\$\{DSH_INTRANET_SUBNET:-([^}"]+)\}"/u.exec(networkBlock)
    expect(trustedMatch?.[1]).toBe('172.30.0.10')
    expect(nginxIpMatch?.[1]).toBe('172.30.0.10')
    expect(subnetMatch?.[1]).toBe('172.30.0.0/24')
    const trustedProxyIp = trustedMatch?.[1] ?? ''
    const nginxIp = nginxIpMatch?.[1] ?? ''
    expect(trustedProxyIp).toBe(nginxIp)
    expect(createTrustedProxyMatcher(subnetMatch?.[1] ?? '').isTrusted(nginxIp)).toBe(true)
    const trustedProxies = createTrustedProxyMatcher(trustedProxyIp)
    expect(trustedProxies.isTrusted(nginxIp)).toBe(true)
    expect(trustedProxies.isTrusted('172.30.0.11')).toBe(false)
    expect(trustedProxies.isTrusted('172.31.0.11')).toBe(false)
  })

  it('nginx aligns per-path client_max_body_size limits with the frozen contract', () => {
    const nginx = readFileSync(join(deployDir, 'nginx-harness.jz.conf'), 'utf8')
    expect(nginx).toMatch(/^\s*client_max_body_size\s+2m\s*;/mu)
    expect(nginx).not.toContain('client_max_body_size 20m')
    const block = (path: string): string => {
      const start = nginx.indexOf(`location ${path} {`)
      expect(start).toBeGreaterThanOrEqual(0)
      const end = nginx.indexOf('\n    }', start)
      expect(end).toBeGreaterThan(start)
      return nginx.slice(start, end)
    }
    expect(block('/app/')).toContain('client_max_body_size 100m;')
    expect(block('^~ /admin/api/releases/uploads/')).toContain('client_max_body_size 32m;')
    expect(block('^~ /admin/api/')).toContain('client_max_body_size 32m;')
    expect(block('^~ /v1/')).toContain('client_max_body_size 32m;')
    expect(block('^~ /v1/')).toContain('proxy_buffering off;')
    expect(block('^~ /v1/')).toContain('add_header X-Accel-Buffering "no" always;')
  })

  it('rejects symlinked or non-directory runtime certificate bridge paths', () => {
    const parent = makeTempParent()
    const filePath = join(parent, 'runtime-certs-file')
    writeFileSync(filePath, 'not a directory')
    expect(() => entrypointModule.ensureRuntimeCertDir(filePath, 1000, 1000)).toThrow(/real directory/u)

    const targetDir = join(parent, 'real-certs-target')
    mkdirSync(targetDir)
    const linkPath = join(parent, 'runtime-certs-link')
    symlinkSync(targetDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    expect(() => entrypointModule.ensureRuntimeCertDir(linkPath, 1000, 1000)).toThrow(/real directory/u)

    const freshDir = join(parent, 'runtime-certs-fresh')
    expect(entrypointModule.ensureRuntimeCertDir(freshDir, 1000, 1000)).toBe(freshDir)
    expect(existsSync(freshDir)).toBe(true)
  })

  it('load-and-deploy rejects legacy CA keys, extended key names, symlinks, and manifests before integrity verification', () => {
    const script = readFileSync(join(deployDir, 'load-and-deploy.sh'), 'utf8')
    expect(script).toContain('reject_forbidden_ca_keys')
    expect(script).not.toContain('quarantine_legacy_ca_keys')
    expect(script).not.toMatch(/\bmv\s/u)
    expect(script).toContain('-type l')
    expect(script).toContain('-iname')
    expect(script).toContain('-path "$DEPLOY_DIR/data"')
    expect(script).toContain('-path "$DEPLOY_DIR/downloads"')
    expect(script).toContain('-prune')
    expect(script).not.toContain("'*ca*key*'")
    expect(script).toContain('DEPLOY_DIR="${DEPLOY_DIR%/}"')
    expect(script).toContain('DEPLOY_DIR="${DEPLOY_DIR:-/}"')
    for (const pattern of [
      "'ca.key'", "'*.ca.key'", "'ca.key.pem'", "'*.ca.key.pem'", "'ca-key.pem'", "'ca_key.pem'",
      "'cakey.pem'", "'ca_private.key'", "'rootca.key'", "'root-ca.key'", "'root_ca.key'",
      "'rootca-key.pem'", "'root-ca-key.pem'", "'root_ca_key.pem'", "'rootca_key.pem'",
      "'intermediateca.key'", "'intermediate-ca.key'", "'intermediate_ca.key'",
      "'intermediate-ca-key.pem'", "'intermediate_ca_key.pem'",
      "'*.p12'", "'*.pfx'", "'*.p8'", "'*.jks'",
    ]) {
      expect(script).toContain(pattern)
    }
    expect(script).toContain(
      "grep -Eqi '[[:space:]](\\*|\\./)?([^[:space:]]*/)?(([^[:space:]]*\\.)?ca\\.key(\\.pem)?|ca[-_]?key\\.pem|ca_private\\.key|(root|intermediate)[-_]?ca([-_]?key\\.pem|\\.key(\\.pem)?)|[^[:space:]]*\\.(p12|pfx|p8|jks))$' SHA256SUMS.txt",
    )
    expect(script).toContain('SHA256SUMS.txt references a forbidden CA private key')
    expect(script.indexOf('reject_forbidden_ca_keys()')).toBeLessThan(script.indexOf('sha256sum -c SHA256SUMS.txt'))
  })

  it('runs reject_forbidden_ca_keys against pruned data and downloads directories and fail-closed cert locations', (ctx: TestContext) => {
    const shell = detectRejectShell()
    if (shell === undefined) {
      ctx.skip()
      return
    }
    const script = readFileSync(join(deployDir, 'load-and-deploy.sh'), 'utf8')
    const start = script.indexOf('reject_forbidden_ca_keys() {')
    const end = script.indexOf('\n}\n', start)
    expect(start).toBeGreaterThanOrEqual(0)
    expect(end).toBeGreaterThan(start)
    const functionSource = script.slice(start, end + 3)
    const normalizeStart = script.indexOf('DEPLOY_DIR="${DEPLOY_DIR%/}"')
    const normalizeEnd = script.indexOf('\ncd "$DEPLOY_DIR"', normalizeStart)
    expect(normalizeStart).toBeGreaterThanOrEqual(0)
    expect(normalizeEnd).toBeGreaterThan(normalizeStart)
    const normalizeSource = script.slice(normalizeStart, normalizeEnd)
    const runReject = (root: string, trailingSlash: boolean) => spawnSync(shell, ['-c', [
      'set -euo pipefail',
      trailingSlash ? 'DEPLOY_DIR="${PWD}/"' : 'DEPLOY_DIR="${PWD}"',
      normalizeSource,
      'die() { printf "[load-and-deploy] ERROR: %s\n" "$*" >&2; exit 1; }',
      functionSource,
      'reject_forbidden_ca_keys',
    ].join('\n')], { cwd: root, encoding: 'utf8' })

    const allowed = makeTempParent()
    mkdirSync(join(allowed, 'data'), { recursive: true })
    mkdirSync(join(allowed, 'downloads'), { recursive: true })
    mkdirSync(join(allowed, 'link-target'), { recursive: true })
    createDirectoryLink(join(allowed, 'link-target'), join(allowed, 'data', 'user-link'))
    writeFileSync(join(allowed, 'data', 'ca.key'), 'KEY\n')
    writeFileSync(join(allowed, 'data', 'rootca-key.pem'), 'KEY\n')
    createDirectoryLink(join(allowed, 'link-target'), join(allowed, 'downloads', 'pkg-link'))
    writeFileSync(join(allowed, 'downloads', 'ca-key.pem'), 'KEY\n')
    writeFileSync(join(allowed, 'downloads', 'b.jks'), 'JKS\n')
    writeFileSync(join(allowed, 'google-nexus-5-vertical-keyboard-1x.avif'), 'AVIF\n')
    writeFileSync(join(allowed, 'google-nexus-5-vertical-keyboard-2x.avif'), 'AVIF\n')
    writeFileSync(join(allowed, 'google-nexus-5x-vertical-keyboard-1x.avif'), 'AVIF\n')
    writeFileSync(join(allowed, 'google-nexus-5x-vertical-keyboard-2x.avif'), 'AVIF\n')
    writeFileSync(join(allowed, 'emailVerificationRequestKeyBindingSigningFailed.md'), 'MD\n')
    writeFileSync(join(allowed, 'server.key'), 'SERVER KEY\n')
    writeFileSync(join(allowed, 'ca.pem'), 'CA PEM\n')
    for (const trailingSlash of [false, true]) {
      const allowedResult = runReject(allowed, trailingSlash)
      expect(allowedResult.stderr, `trailingSlash=${String(trailingSlash)}`).toBe('')
      expect(allowedResult.status, `trailingSlash=${String(trailingSlash)}`).toBe(0)
    }

    const rejected = [
      { name: 'top-level ca_private.key', setup: (root: string) => { writeFileSync(join(root, 'ca_private.key'), 'KEY\n') } },
      { name: 'top-level rootca-key.pem', setup: (root: string) => { writeFileSync(join(root, 'rootca-key.pem'), 'KEY\n') } },
      { name: 'top-level a.p8', setup: (root: string) => { writeFileSync(join(root, 'a.p8'), 'P8\n') } },
      {
        name: 'certs root_ca.key',
        setup: (root: string) => {
          mkdirSync(join(root, 'certs'), { recursive: true })
          writeFileSync(join(root, 'certs', 'root_ca.key'), 'KEY\n')
        },
      },
      {
        name: 'certs intermediate-ca.key',
        setup: (root: string) => {
          mkdirSync(join(root, 'certs'), { recursive: true })
          writeFileSync(join(root, 'certs', 'intermediate-ca.key'), 'KEY\n')
        },
      },
      {
        name: 'certs ca.key.pem',
        setup: (root: string) => {
          mkdirSync(join(root, 'certs'), { recursive: true })
          writeFileSync(join(root, 'certs', 'ca.key.pem'), 'KEY\n')
        },
      },
      {
        name: 'certs b.jks',
        setup: (root: string) => {
          mkdirSync(join(root, 'certs'), { recursive: true })
          writeFileSync(join(root, 'certs', 'b.jks'), 'JKS\n')
        },
      },
      {
        name: 'certs bundle.p12',
        setup: (root: string) => {
          mkdirSync(join(root, 'certs'), { recursive: true })
          writeFileSync(join(root, 'certs', 'bundle.p12'), 'P12\n')
        },
      },
      {
        name: 'top-level symlink',
        setup: (root: string) => {
          mkdirSync(join(root, 'target'), { recursive: true })
          createDirectoryLink(join(root, 'target'), join(root, 'linked-dir'))
        },
      },
    ]
    for (const scenario of rejected) {
      const root = makeTempParent()
      scenario.setup(root)
      const result = runReject(root, true)
      expect(result.status, scenario.name).not.toBe(0)
      expect(result.stderr, scenario.name).toContain('refusing to deploy')
    }
  }, 60_000)

  it('rejects extended CA private key names and symlinks in bundle packaging without inspector false positives', () => {
    const falsePositiveNames = [
      'server.key', 'ca.pem',
      'google-nexus-5-vertical-keyboard-1x.avif', 'google-nexus-5-vertical-keyboard-2x.avif',
      'google-nexus-5x-vertical-keyboard-1x.avif', 'google-nexus-5x-vertical-keyboard-2x.avif',
      'emailVerificationRequestKeyBindingSigningFailed.md',
    ]
    for (const name of falsePositiveNames) {
      expect(bundleModule.isForbiddenBundleFile(name), name).toBe(false)
    }
    const newPrivateKeyNames = [
      'rootca-key.pem', 'root-ca-key.pem', 'root_ca_key.pem', 'rootca_key.pem',
      'intermediateca.key', 'intermediate-ca.key', 'intermediate_ca.key',
      'intermediate-ca-key.pem', 'intermediate_ca_key.pem',
      'ca.key.pem', 'legacy.ca.key.pem', 'a.p8', 'b.jks',
    ]
    for (const name of [
      'ca.key', 'legacy.ca.key', 'rootCA.key', 'rootca.key', 'root-ca.key', 'root_ca.key',
      'ca-key.pem', 'ca_key.pem', 'cakey.pem', 'ca_private.key', 'bundle.p12', 'bundle.pfx',
      ...newPrivateKeyNames,
    ]) {
      expect(bundleModule.isForbiddenBundleFile(name), name).toBe(true)
    }

    const parent = makeTempParent()
    const bundleDir = join(parent, 'extended')
    mkdirSync(join(bundleDir, 'nested'), { recursive: true })
    writeFileSync(join(bundleDir, 'ca.pem'), 'PUBLIC CA CERT\n')
    writeFileSync(join(bundleDir, 'server.key'), 'SERVER KEY\n')
    const forbiddenNames = [
      'rootCA.key', 'root-ca.key', 'ca-key.pem', 'cakey.pem', 'ca_private.key', 'ca_key.pem', 'root_ca.key',
      ...newPrivateKeyNames,
    ]
    for (const name of forbiddenNames) writeFileSync(join(bundleDir, 'nested', name), `${name}\n`)
    for (const name of ['bundle.p12', 'bundle.pfx']) writeFileSync(join(bundleDir, 'nested', name), `${name}\n`)
    const quarantineDir = join(parent, 'quarantine-extended')
    const logs: string[] = []
    const files = bundleModule.sanitizeAndWriteBundleChecksums(bundleDir, {
      quarantineDir,
      logger: (message: string) => { logs.push(message) },
    })
    const quarantinedNames = [...forbiddenNames, 'bundle.p12', 'bundle.pfx']
    expect(logs.filter(line => line.includes('WARNING'))).toHaveLength(quarantinedNames.length)
    expect(files).toEqual(['ca.pem', 'server.key'])
    for (const name of quarantinedNames) {
      expect(existsSync(join(bundleDir, 'nested', name)), name).toBe(false)
      expect(existsSync(join(quarantineDir, 'nested', name)), name).toBe(true)
    }
    const checksums = readFileSync(join(bundleDir, 'SHA256SUMS.txt'), 'utf8')
    for (const name of quarantinedNames) {
      expect(checksums).not.toContain(name)
    }

    const linkParent = makeTempParent()
    const linkBundle = join(linkParent, 'symlink-bundle')
    mkdirSync(linkBundle, { recursive: true })
    const targetDir = join(linkParent, 'link-target')
    mkdirSync(targetDir, { recursive: true })
    createDirectoryLink(targetDir, join(linkBundle, 'rootCA.key'))
    expect(() => bundleModule.sanitizeAndWriteBundleChecksums(linkBundle)).toThrow(/symbolic link/u)
  })

  it('skips symlinks inside the dataDir subtree without touching links or external targets', () => {
    const parent = makeTempParent()
    const dataDir = join(parent, 'data')
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(join(dataDir, 'real.txt'), 'REAL\n')
    const victimDir = join(parent, 'victim')
    mkdirSync(victimDir, { recursive: true })
    const victimFile = join(victimDir, 'keep.txt')
    writeFileSync(victimFile, 'KEEP VICTIM\n')
    const victimBefore = statSync(victimFile)
    createDirectoryLink(victimDir, join(dataDir, 'linked'))
    const chownCalls: string[] = []
    const chmodCalls: string[] = []
    const spyOps: EntrypointFsOps = {
      lstatSync: path => lstatSync(path),
      chownSync: (path) => { chownCalls.push(path) },
      chmodSync: (path) => { chmodCalls.push(path) },
      readdirSync: path => readdirSync(path),
    }
    expect(() => {
      entrypointModule.migrateStateOwnership(dataDir, join(dataDir, 'missing.sqlite'), 1000, 1000, spyOps)
    }).not.toThrow()
    expect(chownCalls).toContain(dataDir)
    expect(chownCalls).toContain(join(dataDir, 'real.txt'))
    for (const untouched of [join(dataDir, 'linked'), victimDir, victimFile]) {
      expect(chownCalls).not.toContain(untouched)
      expect(chmodCalls).not.toContain(untouched)
    }
    expect(readFileSync(victimFile, 'utf8')).toBe('KEEP VICTIM\n')
    expect(statSync(victimFile).mtimeMs).toBe(victimBefore.mtimeMs)
  })

  it('fails closed on symlinked dataDir, dbPath parents and links, and runtime certificate links', () => {
    const parent = makeTempParent()
    const victimDir = join(parent, 'victim')
    mkdirSync(victimDir, { recursive: true })
    const victimFile = join(victimDir, 'keep.txt')
    writeFileSync(victimFile, 'KEEP VICTIM\n')
    const victimBefore = statSync(victimFile)
    const realData = join(parent, 'real-data')
    mkdirSync(realData, { recursive: true })
    const dataLink = join(parent, 'data-link')
    createDirectoryLink(realData, dataLink)
    expect(() => { entrypointModule.prepareStateDir(dataLink) }).toThrow(/symlink|real directory/u)
    expect(() => { entrypointModule.migrateStateOwnership(dataLink, join(realData, 'missing.sqlite'), 1000, 1000) })
      .toThrow(/real directory/u)
    expect(readdirSync(realData)).toEqual([])

    const dataDir2 = join(parent, 'data2')
    mkdirSync(dataDir2, { recursive: true })
    const dbLink = join(parent, 'enterprise.sqlite')
    createDirectoryLink(victimDir, dbLink)
    expect(() => { entrypointModule.migrateStateOwnership(dataDir2, dbLink, 1000, 1000) }).toThrow(/regular file/u)
    expect(readFileSync(victimFile, 'utf8')).toBe('KEEP VICTIM\n')
    expect(statSync(victimFile).mtimeMs).toBe(victimBefore.mtimeMs)

    const dbParentLink = join(parent, 'db-parent-link')
    createDirectoryLink(victimDir, dbParentLink)
    expect(() => { entrypointModule.migrateStateOwnership(dataDir2, join(dbParentLink, 'missing.sqlite'), 1000, 1000) })
      .toThrow(/symbolic link/u)

    const dbDirectory = join(parent, 'db-directory')
    mkdirSync(dbDirectory, { recursive: true })
    expect(() => { entrypointModule.migrateStateOwnership(dataDir2, dbDirectory, 1000, 1000) }).toThrow(/regular file/u)

    const dataDir3 = join(parent, 'data3')
    mkdirSync(dataDir3, { recursive: true })
    const danglingTarget = join(parent, 'dangling-target')
    mkdirSync(danglingTarget, { recursive: true })
    const danglingDb = join(parent, 'dangling.sqlite')
    createDirectoryLink(danglingTarget, danglingDb)
    rmSync(danglingTarget, { recursive: true, force: true })
    expect(existsSync(danglingDb)).toBe(false)
    expect(lstatSync(danglingDb).isSymbolicLink()).toBe(true)
    expect(() => { entrypointModule.migrateStateOwnership(dataDir3, danglingDb, 1000, 1000) }).toThrow(/regular file/u)

    const runtimeDir = join(parent, 'runtime-certs')
    mkdirSync(runtimeDir, { recursive: true })
    const runtimeVictim = join(parent, 'runtime-victim')
    mkdirSync(runtimeVictim, { recursive: true })
    const runtimeKeep = join(runtimeVictim, 'keep.txt')
    writeFileSync(runtimeKeep, 'KEEP RUNTIME VICTIM\n')
    const runtimeBefore = statSync(runtimeKeep)
    createDirectoryLink(runtimeVictim, join(runtimeDir, 'server.key'))
    const sourceCert = join(parent, 'source.key')
    writeFileSync(sourceCert, 'CERT MATERIAL\n')
    const testUid = process.getuid?.() ?? 1000
    const testGid = process.getgid?.() ?? 1000
    expect(() => entrypointModule.bridgeTlsFile(sourceCert, 'server.key', 0o400, testUid, testGid, runtimeDir))
      .toThrow(/regular file/u)
    expect(readFileSync(runtimeKeep, 'utf8')).toBe('KEEP RUNTIME VICTIM\n')
    expect(statSync(runtimeKeep).mtimeMs).toBe(runtimeBefore.mtimeMs)
    expect(readdirSync(runtimeVictim)).toEqual(['keep.txt'])
    const written = entrypointModule.bridgeTlsFile(sourceCert, 'server.crt', 0o444, testUid, testGid, runtimeDir)
    expect(written).toBe(join(runtimeDir, 'server.crt'))
    expect(readFileSync(join(runtimeDir, 'server.crt'), 'utf8')).toBe('CERT MATERIAL\n')
    const runtimeKeyDir = join(parent, 'runtime-certs-key')
    const writtenKey = entrypointModule.bridgeTlsFile(sourceCert, 'server.key', 0o400, testUid, testGid, runtimeKeyDir)
    expect(writtenKey).toBe(join(runtimeKeyDir, 'server.key'))
    expect(readFileSync(join(runtimeKeyDir, 'server.key'), 'utf8')).toBe('CERT MATERIAL\n')
    if (process.platform !== 'win32') {
      const keyStat = statSync(join(runtimeKeyDir, 'server.key'))
      expect(keyStat.mode & 0o777).toBe(0o400)
      expect(keyStat.uid).toBe(testUid)
      expect(keyStat.gid).toBe(testGid)
    }
  })

  it('drops root privileges in initgroups -> setgid -> setuid order for --healthcheck', () => {
    const calls: string[] = []
    const result = entrypointModule.dropHealthcheckPrivilegesIfRoot({
      canDropPrivileges: true,
      initgroups: (group, gid) => { calls.push(`initgroups:${group}:${String(gid)}`) },
      setgid: (gid) => { calls.push(`setgid:${String(gid)}`) },
      setuid: (uid) => { calls.push(`setuid:${String(uid)}`) },
      fail: () => { calls.push('fail') },
    })
    expect(result).toBe(true)
    expect(calls).toEqual(['initgroups:node:1000', 'setgid:1000', 'setuid:1000'])
    expect(entrypointModule.dropHealthcheckPrivilegesIfRoot({ canDropPrivileges: false })).toBe(false)

    const failures: string[] = []
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const failed = entrypointModule.dropHealthcheckPrivilegesIfRoot({
        canDropPrivileges: true,
        initgroups: () => { throw new Error('initgroups denied') },
        setgid: () => { failures.push('setgid') },
        setuid: () => { failures.push('setuid') },
        fail: () => { failures.push('fail') },
      })
      expect(failed).toBe(false)
      expect(failures).toEqual(['fail'])
    } finally {
      stderrSpy.mockRestore()
    }
  })

  it('prunes stale enterprise-server image tars while preserving the active tar and nginx tar', () => {
    const parent = makeTempParent()
    const missingImagesDir = join(parent, 'missing-images')
    expect(bundleModule.pruneStaleServerImageTars(missingImagesDir, 'dsh-enterprise-server-0.1.2-amd64.tar')).toEqual([])

    const imagesDir = join(parent, 'images')
    mkdirSync(imagesDir, { recursive: true })
    writeFileSync(join(imagesDir, 'dsh-enterprise-server-0.1.0-amd64.tar'), 'old-0.1.0')
    writeFileSync(join(imagesDir, 'dsh-enterprise-server-0.1.1-amd64.tar'), 'old-0.1.1')
    writeFileSync(join(imagesDir, 'dsh-enterprise-server-0.1.2-amd64.tar'), 'active-0.1.2')
    writeFileSync(join(imagesDir, 'nginx-stable-alpine-amd64.tar'), 'nginx')
    writeFileSync(join(imagesDir, 'notes.txt'), 'keep')

    const removed = bundleModule.pruneStaleServerImageTars(imagesDir, 'dsh-enterprise-server-0.1.2-amd64.tar')
    expect(removed).toEqual([
      'dsh-enterprise-server-0.1.0-amd64.tar',
      'dsh-enterprise-server-0.1.1-amd64.tar',
    ])
    expect(existsSync(join(imagesDir, 'dsh-enterprise-server-0.1.0-amd64.tar'))).toBe(false)
    expect(existsSync(join(imagesDir, 'dsh-enterprise-server-0.1.1-amd64.tar'))).toBe(false)
    expect(existsSync(join(imagesDir, 'dsh-enterprise-server-0.1.2-amd64.tar'))).toBe(true)
    expect(existsSync(join(imagesDir, 'nginx-stable-alpine-amd64.tar'))).toBe(true)
    expect(existsSync(join(imagesDir, 'notes.txt'))).toBe(true)
  })

  it('keeps offline bundle image tags and tar names aligned with enterprise-server package.json version', () => {
    const packageJsonPath = fileURLToPath(new URL('../package.json', import.meta.url))
    const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as { version: string }
    const expectedVersion = pkg.version
    const expectedTag = `dsh-enterprise-server:${expectedVersion}-offline`
    const expectedTar = `dsh-enterprise-server-${expectedVersion}-amd64.tar`

    const buildScript = readFileSync(join(deployDir, 'build-offline-bundle.mjs'), 'utf8')
    const compose = readFileSync(join(deployDir, 'docker-compose.yml'), 'utf8')
    const deployScript = readFileSync(join(deployDir, 'load-and-deploy.sh'), 'utf8')
    const registerKeyScript = readFileSync(join(deployDir, 'register-client-key.mjs'), 'utf8')
    const renderedReadme = bundleModule.renderBundleReadme(expectedVersion)

    expect(buildScript).toContain(`const SERVER_TAG = '${expectedTag}'`)
    expect(buildScript).toContain(`join(imagesDir, '${expectedTar}')`)
    expect(buildScript).toContain('writeFileSync(join(BUNDLE_DIR, \'README-服务端部署与配对指南.md\'), renderBundleReadme())')
    expect(bundleModule.BUNDLE_FILES).toContain('register-client-key.mjs')
    expect(registerKeyScript).toContain('DSH_CLIENT_KEY_ID')
    expect(registerKeyScript).toContain('DSH_CLIENT_KEY_HASH')
    expect(registerKeyScript).toContain('DSH_CLIENT_KEY_LAST4')
    expect(registerKeyScript).not.toContain('ck_969aa027')
    expect(registerKeyScript).not.toContain('9e9a2ad1')
    expect(registerKeyScript).not.toContain('10.128.4.9')
    expect(renderedReadme).not.toContain('10.128.4.9')
    expect(renderedReadme).toContain('<SERVER_IP>')
    expect(renderedReadme).toContain(`images/${expectedTar}`)
    expect(renderedReadme).toContain(expectedTag)
    expect(renderedReadme).toContain('ca.pem')
    expect(renderedReadme).toContain('离线隔离保存')
    expect(renderedReadme).not.toContain('`ca.pem` / `ca.key`')
    expect(renderedReadme).not.toContain('{{SERVER_VERSION}}')
    expect(renderedReadme).not.toContain('0.1.1')
    expect(compose).toMatch(new RegExp(`^\\s+image:\\s+${expectedTag.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\s*$`, 'mu'))
    expect(deployScript).toContain(`docker image inspect ${expectedTag}`)
    expect(deployScript).toContain(`image ${expectedTag} is not present after docker load`)
  })

  it('aligns DSH_HOSTED_WEB_GATEWAY_URL via docker-compose without mutating enterprise-server.env', () => {
    const envFile = readFileSync(join(deployDir, 'enterprise-server.env'), 'utf8')
    const compose = readFileSync(join(deployDir, 'docker-compose.yml'), 'utf8')
    expect(envFile).not.toMatch(/^\s*DSH_HOSTED_WEB_GATEWAY_URL=https:\/\/harness\.internal\.example\s*$/mu)
    expect(envFile).not.toMatch(/^\s*DSH_HOSTED_WEB_GATEWAY_URL=/mu)
    expect(compose).toContain('DSH_HOSTED_WEB_GATEWAY_URL: "${DSH_HOSTED_WEB_GATEWAY_URL:-https://harness.jz}"')
  })

  it('passes explicit --key-id, --key-hash, and --last4 flags on every register-client-key.mjs invocation and keeps LF endings', () => {
    const airgapScript = readFileSync(join(deployDir, 'verify', 'verify-airgap.mjs'), 'utf8')
    const deployScript = readFileSync(join(deployDir, 'load-and-deploy.sh'), 'utf8')
    const readmeTmpl = readFileSync(join(deployDir, 'bundle-readme.zh.tmpl'), 'utf8')
    const dockerfile = readFileSync(join(deployDir, 'Dockerfile'), 'utf8')

    expect(deployScript).not.toContain('\r')
    for (const [name, content] of [
      ['verify-airgap.mjs', airgapScript],
      ['load-and-deploy.sh', deployScript],
      ['bundle-readme.zh.tmpl', readmeTmpl],
      ['Dockerfile', dockerfile],
    ] as const) {
      expect(content, name).toContain('register-client-key.mjs')
      expect(content, name).toContain('--key-id')
      expect(content, name).toContain('--key-hash')
      expect(content, name).toContain('--last4')
    }
    expect(airgapScript).toContain("createHash('sha256')")
    expect(airgapScript).not.toMatch(/['"]node['"],\s*['"]\/app\/register-client-key\.mjs['"],\s*\]/u)
    expect(deployScript).not.toMatch(/node \/app\/register-client-key\.mjs[ \t]*$/mu)
    expect(readmeTmpl).not.toMatch(/node \/app\/register-client-key\.mjs[ \t]*$/mu)
    expect(dockerfile).not.toMatch(/node \/app\/register-client-key\.mjs[ \t]*$/mu)
  })
})

interface SyntheticTarEntry {
  readonly name: string
  readonly content?: Buffer | string
  readonly type?: 'file' | 'directory'
}

function buildSyntheticTarGz(entries: readonly SyntheticTarEntry[]): Buffer {
  const chunks: Buffer[] = []
  const mtimeOctal = '15000000000\0'
  for (const entry of entries) {
    const isDir = entry.type === 'directory'
    const payload = isDir
      ? Buffer.alloc(0)
      : Buffer.isBuffer(entry.content)
        ? entry.content
        : Buffer.from(entry.content ?? '', 'utf8')
    const header = Buffer.alloc(512)
    Buffer.from(entry.name, 'utf8').copy(header, 0)
    header.write(isDir ? '0000755\0' : '0000644\0', 100, 8, 'ascii')
    header.write('0000000\0', 108, 8, 'ascii')
    header.write('0000000\0', 116, 8, 'ascii')
    header.write(payload.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii')
    header.write(mtimeOctal, 136, 12, 'ascii')
    header.fill(0x20, 148, 156)
    header.write(isDir ? '5' : '0', 156, 1, 'ascii')
    header.write('ustar\0', 257, 6, 'ascii')
    header.write('00', 263, 2, 'ascii')
    let sum = 0
    for (let i = 0; i < 512; i += 1) sum += header[i] as number
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
    chunks.push(header)
    if (payload.length > 0) {
      chunks.push(payload)
      const remainder = payload.length % 512
      if (remainder !== 0) chunks.push(Buffer.alloc(512 - remainder))
    }
  }
  chunks.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(chunks))
}

function sha256Buffer(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex')
}

function collectSymlinks(rootDir: string, prefix = ''): string[] {
  const found: string[] = []
  for (const entry of readdirSync(join(rootDir, prefix))) {
    const rel = prefix === '' ? entry : `${prefix}/${entry}`
    const info = lstatSync(join(rootDir, rel))
    if (info.isSymbolicLink()) found.push(rel)
    else if (info.isDirectory()) found.push(...collectSymlinks(rootDir, rel))
  }
  return found
}

function createSyntheticWarehouse(parent: string): {
  warehouseDir: string
  skillSha: string
  pluginTarName: string
  depTarName: string
} {
  const warehouseDir = join(parent, 'warehouse')
  mkdirSync(join(warehouseDir, 'market'), { recursive: true })
  mkdirSync(join(warehouseDir, 'seed'), { recursive: true })
  mkdirSync(join(warehouseDir, 'skills', 'packages'), { recursive: true })

  const depTgz = buildSyntheticTarGz([
    {
      name: 'package/package.json',
      content: JSON.stringify({ name: 'tiny-dep', version: '1.0.0', main: 'index.js' }),
    },
    { name: 'package/index.js', content: 'export const ok = true\n' },
  ])
  const pluginTgz = buildSyntheticTarGz([
    {
      name: 'package/package.json',
      content: JSON.stringify({
        name: '@intranet/seed-demo',
        version: '1.0.0',
        description: 'Seed demo plugin',
        main: 'index.js',
        dependencies: { 'tiny-dep': '1.0.0' },
        engines: { dsh: '>=0.2.1' },
      }),
    },
    { name: 'package/index.js', content: "export { ok } from 'tiny-dep'\n" },
  ])
  const depTarName = 'tiny-dep-1.0.0.tgz'
  const pluginTarName = 'seed-demo-1.0.0.tgz'
  const registryStorageTar = buildSyntheticTarGz([
    { name: `storage/tiny-dep/${depTarName}`, content: depTgz },
    { name: `storage/@intranet/seed-demo/${pluginTarName}`, content: pluginTgz },
  ])
  writeFileSync(join(warehouseDir, 'seed', 'registry-storage.tar.gz'), registryStorageTar)

  const skillArchive = buildSyntheticTarGz([
    { name: 'office-helper', type: 'directory' },
    {
      name: 'office-helper/SKILL.md',
      content: '---\nname: office-helper\ntitle: 公文助手\nversion: 1.0.0\ncategory: office\ndescription: 离线公文模板助手\n---\n\n# 公文助手\n',
    },
  ])
  const skillSha = sha256Buffer(skillArchive)
  writeFileSync(join(warehouseDir, 'skills', 'packages', `${skillSha}.tar.gz`), skillArchive)

  writeFileSync(
    join(warehouseDir, 'market', 'index.template.json'),
    JSON.stringify({
      format: 1,
      plugins: [
        {
          name: '@intranet/seed-demo',
          title: { zh: '演示插件', en: 'Demo Plugin' },
          description: { zh: '离线种子演示插件', en: 'Offline seed demo plugin' },
          metadata: { category: 'tools', labels: ['recommended'], keywords: ['demo'] },
          versions: [{ version: '1.0.0', publishTimestamp: 1_763_600_000 }],
        },
      ],
    }, null, 2) + '\n',
    'utf8',
  )
  writeFileSync(
    join(warehouseDir, 'market', 'skills.json'),
    JSON.stringify({
      schema: 1,
      skills: [
        {
          name: 'office-helper',
          title: { zh: '公文助手', en: 'Office Helper' },
          description: { zh: '离线公文模板助手', en: 'Offline doc helper' },
          category: 'office',
          tags: ['office'],
          recommended: true,
          versions: [
            {
              version: '1.0.0',
              sha256: skillSha,
              bytes: skillArchive.length,
              warehouse: { architectures: ['amd64'], runtimeCondition: 'local', requirements: '' },
            },
          ],
        },
      ],
    }, null, 2) + '\n',
    'utf8',
  )

  return { warehouseDir, skillSha, pluginTarName, depTarName }
}

describe('offline plugin market bundle and proxy assets', () => {
  it('nginx exposes unbuffered /npm/, /plugin-market/, and /admin/api/plugin-market/uploads/ blocks', () => {
    const nginx = readFileSync(join(deployDir, 'nginx-harness.jz.conf'), 'utf8')
    const block = (locationExpr: string): string => {
      const start = nginx.indexOf(`location ${locationExpr} {`)
      expect(start, `missing location ${locationExpr}`).toBeGreaterThanOrEqual(0)
      const end = nginx.indexOf('\n    }', start)
      expect(end, `unclosed location ${locationExpr}`).toBeGreaterThan(start)
      return nginx.slice(start, end)
    }

    const npmBlock = block('^~ /npm/')
    const marketBlock = block('^~ /plugin-market/')
    const uploadsBlock = block('^~ /admin/api/plugin-market/uploads/')

    for (const [name, content] of [
      ['/npm/', npmBlock],
      ['/plugin-market/', marketBlock],
      ['/admin/api/plugin-market/uploads/', uploadsBlock],
    ] as const) {
      expect(content, name).toContain('proxy_buffering off;')
      expect(content, name).toContain('gzip off;')
    }

    for (const [name, content] of [
      ['/npm/', npmBlock],
      ['/plugin-market/', marketBlock],
    ] as const) {
      expect(content, name).toContain('limit_except GET HEAD { deny all; }')
      expect(content, name).toContain('proxy_set_header Range $http_range;')
      expect(content, name).toContain('proxy_set_header If-Range $http_if_range;')
    }

    expect(uploadsBlock).toContain('client_max_body_size 32m;')
  })

  it('docker-compose mounts plugin-seed read-only, sets DSH_PLUGIN_SEED_DIR, omits Verdaccio, and exposes only 443', () => {
    const compose = readFileSync(join(deployDir, 'docker-compose.yml'), 'utf8')
    expect(compose).toContain('./plugin-seed:/var/lib/dsh-enterprise/plugin-seed:ro')
    expect(compose).toContain('DSH_PLUGIN_SEED_DIR')
    expect(compose.toLowerCase()).not.toContain('verdaccio')

    const activeLines = compose
      .split('\n')
      .filter(line => !line.trimStart().startsWith('#'))
    const publishedPorts: string[] = []
    let inPorts = false
    let portsIndent = 0
    for (const line of activeLines) {
      const match = /^(\s*)ports:\s*$/u.exec(line)
      if (match !== null) {
        inPorts = true
        portsIndent = (match[1] ?? '').length
        continue
      }
      if (!inPorts) continue
      if (line.trim() === '') continue
      const indent = line.length - line.trimStart().length
      if (indent <= portsIndent) {
        inPorts = false
        continue
      }
      publishedPorts.push(line.trim())
    }
    expect(publishedPorts).toEqual(['- "443:443"'])
  })

  it('load-and-deploy covers plugin-seed verification and uses LF line endings', (ctx: TestContext) => {
    const script = readFileSync(join(deployDir, 'load-and-deploy.sh'), 'utf8')
    expect(script).not.toContain('\r')
    expect(script).toContain('plugin-seed')
    expect(script).toContain('./plugin-seed/SEED_MANIFEST.json')
    expect(script).toContain('-path "$DEPLOY_DIR/data"')
    expect(script).toContain('-path "$DEPLOY_DIR/downloads"')
    expect(script).not.toContain('-path "$DEPLOY_DIR/plugin-seed"')

    const shell = detectRejectShell()
    if (shell === undefined) {
      ctx.skip()
      return
    }
    const start = script.indexOf('reject_forbidden_ca_keys() {')
    const end = script.indexOf('\n}\n', start)
    const functionSource = script.slice(start, end + 3)
    const normalizeStart = script.indexOf('DEPLOY_DIR="${DEPLOY_DIR%/}"')
    const normalizeEnd = script.indexOf('\ncd "$DEPLOY_DIR"', normalizeStart)
    const normalizeSource = script.slice(normalizeStart, normalizeEnd)

    const runReject = (root: string) => spawnSync(shell, ['-c', [
      'set -euo pipefail',
      'DEPLOY_DIR="${PWD}"',
      normalizeSource,
      'die() { printf "[load-and-deploy] ERROR: %s\n" "$*" >&2; exit 1; }',
      functionSource,
      'reject_forbidden_ca_keys',
    ].join('\n')], { cwd: root, encoding: 'utf8' })

    const withSeedKey = makeTempParent()
    mkdirSync(join(withSeedKey, 'plugin-seed'), { recursive: true })
    writeFileSync(join(withSeedKey, 'plugin-seed', 'ca.key'), 'FORBIDDEN\n')
    const keyResult = runReject(withSeedKey)
    expect(keyResult.status).not.toBe(0)
    expect(keyResult.stderr).toContain('plugin-seed/ca.key')

    const withSeedLink = makeTempParent()
    mkdirSync(join(withSeedLink, 'plugin-seed'), { recursive: true })
    mkdirSync(join(withSeedLink, 'outside'), { recursive: true })
    createDirectoryLink(join(withSeedLink, 'outside'), join(withSeedLink, 'plugin-seed', 'linked'))
    const linkResult = runReject(withSeedLink)
    expect(linkResult.status).not.toBe(0)
    expect(linkResult.stderr).toContain('symbolic link')
  })

  it('build-offline-bundle checksums plugin-seed files and rejects symlinks and CA private keys inside plugin-seed', async () => {
    const parent = makeTempParent()
    const bundleDir = join(parent, 'bundle-with-seed')
    mkdirSync(join(bundleDir, 'plugin-seed', 'npm', 'tiny-dep'), { recursive: true })
    mkdirSync(join(bundleDir, 'plugin-seed', 'skills', 'packages'), { recursive: true })
    writeFileSync(join(bundleDir, 'ca.pem'), 'PUBLIC CA\n')
    writeFileSync(join(bundleDir, 'plugin-seed', 'SEED_MANIFEST.json'), '{"schema":1}\n')
    writeFileSync(join(bundleDir, 'plugin-seed', 'index.template.json'), '{"format":1,"plugins":[]}\n')
    writeFileSync(join(bundleDir, 'plugin-seed', 'skills.json'), '{"schema":1,"skills":[]}\n')
    writeFileSync(join(bundleDir, 'plugin-seed', 'npm', 'tiny-dep', 'tiny-dep-1.0.0.tgz'), 'tgz-bytes')
    const fakeSkill = `${'a'.repeat(64)}.tar.gz`
    writeFileSync(join(bundleDir, 'plugin-seed', 'skills', 'packages', fakeSkill), 'skill-bytes')

    const files = bundleModule.sanitizeAndWriteBundleChecksums(bundleDir)
    const checksums = readFileSync(join(bundleDir, 'SHA256SUMS.txt'), 'utf8')
    const expectedEntries = [
      'plugin-seed/SEED_MANIFEST.json',
      'plugin-seed/index.template.json',
      'plugin-seed/skills.json',
      'plugin-seed/npm/tiny-dep/tiny-dep-1.0.0.tgz',
      `plugin-seed/skills/packages/${fakeSkill}`,
    ]
    for (const rel of expectedEntries) {
      expect(files, rel).toContain(rel)
      const digest = sha256Buffer(readFileSync(join(bundleDir, ...rel.split('/'))))
      expect(checksums, rel).toContain(`${digest}  ${rel}`)
    }

    // Reject symlink inside plugin-seed/ during checksum generation.
    const symlinkBundle = join(parent, 'bundle-seed-symlink')
    mkdirSync(join(symlinkBundle, 'plugin-seed'), { recursive: true })
    mkdirSync(join(parent, 'ext-target'), { recursive: true })
    createDirectoryLink(join(parent, 'ext-target'), join(symlinkBundle, 'plugin-seed', 'bad-link'))
    expect(() => bundleModule.sanitizeAndWriteBundleChecksums(symlinkBundle)).toThrow(/symbolic link/u)

    // Quarantine CA private key inside plugin-seed/ and refuse it in assemblePluginSeed.
    const caKeyBundle = join(parent, 'bundle-seed-cakey')
    const caKeySeed = join(parent, 'seed-with-cakey')
    mkdirSync(join(caKeyBundle, 'plugin-seed'), { recursive: true })
    mkdirSync(caKeySeed, { recursive: true })
    writeFileSync(join(caKeyBundle, 'plugin-seed', 'ca.key'), 'CA PRIVATE\n')
    writeFileSync(join(caKeySeed, 'ca.key'), 'CA PRIVATE\n')
    const quarantinedFiles = bundleModule.sanitizeAndWriteBundleChecksums(caKeyBundle, {
      quarantineDir: join(parent, 'quarantine-seed'),
    })
    expect(quarantinedFiles).not.toContain('plugin-seed/ca.key')
    expect(existsSync(join(caKeyBundle, 'plugin-seed', 'ca.key'))).toBe(false)
    await expect(
      bundleModule.assemblePluginSeed(join(parent, 'bundle-target'), { pluginSeedDir: caKeySeed }),
    ).rejects.toThrow(/forbidden CA private key/iu)

    const symlinkSeed = join(parent, 'seed-with-symlink')
    mkdirSync(symlinkSeed, { recursive: true })
    createDirectoryLink(join(parent, 'ext-target'), join(symlinkSeed, 'evil-link'))
    await expect(
      bundleModule.assemblePluginSeed(join(parent, 'bundle-target-link'), { pluginSeedDir: symlinkSeed }),
    ).rejects.toThrow(/symbolic link/iu)
  })

  it('prepare-plugin-seed assembles a synthetic warehouse directory and passes --verify-only with zero symlinks', () => {
    const parent = makeTempParent()
    const { warehouseDir, skillSha, pluginTarName, depTarName } = createSyntheticWarehouse(parent)
    const outputDir = join(parent, 'plugin-seed-out')
    const prepareScript = join(deployDir, 'prepare-plugin-seed.mjs')

    const buildRun = spawnSync(
      process.execPath,
      [prepareScript, '--output', outputDir, '--warehouse-dir', warehouseDir],
      { encoding: 'utf8' },
    )
    expect(buildRun.status, buildRun.stderr + '\n' + buildRun.stdout).toBe(0)

    expect(existsSync(join(outputDir, 'SEED_MANIFEST.json'))).toBe(true)
    expect(existsSync(join(outputDir, 'index.template.json'))).toBe(true)
    expect(existsSync(join(outputDir, 'skills.json'))).toBe(true)
    expect(existsSync(join(outputDir, 'npm', 'tiny-dep', depTarName))).toBe(true)
    expect(existsSync(join(outputDir, 'npm', '@intranet', 'seed-demo', pluginTarName))).toBe(true)
    expect(existsSync(join(outputDir, 'skills', 'packages', `${skillSha}.tar.gz`))).toBe(true)
    expect(collectSymlinks(outputDir)).toEqual([])

    const manifest = JSON.parse(readFileSync(join(outputDir, 'SEED_MANIFEST.json'), 'utf8')) as {
      schema: number
      counts: { plugins: number; npmTarballs: number; skills: number; skillPackages: number }
    }
    expect(manifest.schema).toBe(1)
    expect(manifest.counts).toMatchObject({
      plugins: 1,
      npmTarballs: 2,
      skills: 1,
      skillPackages: 1,
    })

    const verifyRun = spawnSync(
      process.execPath,
      [prepareScript, '--output', outputDir, '--verify-only'],
      { encoding: 'utf8' },
    )
    expect(verifyRun.status, verifyRun.stderr + '\n' + verifyRun.stdout).toBe(0)
    expect(verifyRun.stdout).toContain('verified plugin-seed OK')
  })

  it('docker-entrypoint skips plugin-seed alongside downloads in migrateStateOwnership', () => {
    const parent = makeTempParent()
    const dataDir = join(parent, 'data')
    mkdirSync(join(dataDir, 'downloads'), { recursive: true })
    mkdirSync(join(dataDir, 'plugin-seed', 'npm'), { recursive: true })
    writeFileSync(join(dataDir, 'downloads', 'client.deb'), 'deb')
    writeFileSync(join(dataDir, 'plugin-seed', 'npm', 'dep.tgz'), 'tgz')
    writeFileSync(join(dataDir, 'real.txt'), 'real')

    const chownCalls: string[] = []
    const spyOps: EntrypointFsOps = {
      lstatSync: path => lstatSync(path),
      chownSync: (path) => { chownCalls.push(path) },
      chmodSync: () => {},
      readdirSync: path => readdirSync(path),
    }

    entrypointModule.migrateStateOwnership(dataDir, join(dataDir, 'missing.sqlite'), 1000, 1000, spyOps)
    expect(chownCalls).toContain(join(dataDir, 'real.txt'))
    expect(chownCalls.some(p => p.includes('downloads'))).toBe(false)
    expect(chownCalls.some(p => p.includes('plugin-seed'))).toBe(false)
  })

  it('load-and-deploy avoids {64} regex quantifier and pins docker compose -f and --env-file', () => {
    const script = readFileSync(join(deployDir, 'load-and-deploy.sh'), 'utf8')
    expect(script).not.toContain('{64}')
    expect(script).toContain('ENV_FILE="${ENV_FILE:-${DEPLOY_DIR}/enterprise-server.env}"')
    expect(script).toContain('docker compose -f "${DEPLOY_DIR}/docker-compose.yml" --env-file "${ENV_FILE}" up -d')
    expect(script).toContain('docker compose -f "${DEPLOY_DIR}/docker-compose.yml" --env-file "${ENV_FILE}" ps -q enterprise-server')
  })

  it('build-offline-bundle excludes data/ and downloads/* except downloads/README.txt', () => {
    const parent = makeTempParent()
    const bundleDir = join(parent, 'exclude-check')
    mkdirSync(join(bundleDir, 'data'), { recursive: true })
    mkdirSync(join(bundleDir, 'downloads'), { recursive: true })
    writeFileSync(join(bundleDir, 'docker-compose.yml'), 'services: {}\n')
    writeFileSync(join(bundleDir, 'data', 'runtime.db'), 'sqlite\n')
    writeFileSync(join(bundleDir, 'downloads', 'README.txt'), 'readme\n')
    writeFileSync(join(bundleDir, 'downloads', 'client.exe'), 'exe\n')

    const files = bundleModule.sanitizeAndWriteBundleChecksums(bundleDir)
    expect(files).toContain('docker-compose.yml')
    expect(files).toContain('downloads/README.txt')
    expect(files).not.toContain('data/runtime.db')
    expect(files).not.toContain('downloads/client.exe')
  })

  it('verify_no_unlisted_delivery_files validates full bundle root, runtime exclusions, and SHA256SUMS edge formats (R1/R6/L12)', (ctx: TestContext) => {
    const shell = detectRejectShell()
    if (shell === undefined) {
      ctx.skip()
      return
    }
    const script = readFileSync(join(deployDir, 'load-and-deploy.sh'), 'utf8')
    const start = script.indexOf('verify_no_unlisted_delivery_files() {')
    const end = script.indexOf('\n}\n', start)
    expect(start).toBeGreaterThanOrEqual(0)
    expect(end).toBeGreaterThan(start)
    const functionSource = script.slice(start, end + 3)

    const runVerify = (root: string) => spawnSync(shell, ['-c', [
      'set -euo pipefail',
      'die() { printf "[load-and-deploy] ERROR: %s\n" "$*" >&2; exit 1; }',
      functionSource,
      'verify_no_unlisted_delivery_files',
    ].join('\n')], { cwd: root, encoding: 'utf8' })

    const createFullBundle = (
      root: string,
      opts: { crlf?: boolean; extraEntries?: (files: Array<{ rel: string; body: string }>) => string[] } = {},
    ): void => {
      mkdirSync(join(root, 'downloads'), { recursive: true })
      mkdirSync(join(root, 'images'), { recursive: true })
      mkdirSync(join(root, 'plugin-seed'), { recursive: true })
      mkdirSync(join(root, 'data'), { recursive: true })
      const files = [
        { rel: 'docker-compose.yml', body: 'services: {}\n' },
        { rel: 'enterprise-server.env.example', body: 'EXAMPLE=1\n' },
        { rel: 'downloads/README.txt', body: 'readme\n' },
        { rel: 'images/a.tar', body: 'tar\n' },
        { rel: 'plugin-seed/p.tgz', body: 'tgz\n' },
      ]
      for (const file of files) writeFileSync(join(root, ...file.rel.split('/')), file.body)
      // Allowed runtime files outside SHA256SUMS.txt
      writeFileSync(join(root, 'data', 'runtime.db'), 'db\n')
      writeFileSync(join(root, 'downloads', 'client.exe'), 'client\n')
      writeFileSync(join(root, 'enterprise-server.env'), 'PRECONFIGURED=1\n')
      const lines = opts.extraEntries
        ? opts.extraEntries(files)
        : files.map(file => `${sha256(file.body)}  ${file.rel}`)
      const sep = opts.crlf ? '\r\n' : '\n'
      writeFileSync(join(root, 'SHA256SUMS.txt'), lines.join(sep) + sep)
    }

    // 1. Valid complete bundle passes
    const validRoot = makeTempParent()
    createFullBundle(validRoot)
    const validRun = runVerify(validRoot)
    expect(validRun.stderr).toBe('')
    expect(validRun.status).toBe(0)

    // 2. Spaces in filename, ./ prefix, * binary marker, and CRLF line endings all parse properly
    const edgeRoot = makeTempParent()
    createFullBundle(edgeRoot, {
      crlf: true,
      extraEntries: (files) => {
        writeFileSync(join(edgeRoot, 'release notes v1.txt'), 'notes\n')
        return [
          `${sha256(files[0]!.body)} *./${files[0]!.rel}`,
          `${sha256(files[1]!.body)}  ./${files[1]!.rel}`,
          `${sha256(files[2]!.body)} *${files[2]!.rel}`,
          `${sha256(files[3]!.body)}  ${files[3]!.rel}`,
          `${sha256(files[4]!.body)} *./${files[4]!.rel}`,
          `${sha256('notes\n')} *./release notes v1.txt`,
        ]
      },
    })
    const edgeRun = runVerify(edgeRoot)
    expect(edgeRun.stderr).toBe('')
    expect(edgeRun.status).toBe(0)

    // 3. Unlisted files in images/, plugin-seed/, root override/.env, and downloads/README.txt are rejected
    const unlistedCases: Array<{ name: string; inject: (root: string) => void; expectMatch: string }> = [
      {
        name: 'unlisted file under images/',
        inject: (root) => { writeFileSync(join(root, 'images', 'rogue.tar'), 'rogue\n') },
        expectMatch: 'images/rogue.tar',
      },
      {
        name: 'docker-compose.override.yml at root',
        inject: (root) => { writeFileSync(join(root, 'docker-compose.override.yml'), 'services: {}\n') },
        expectMatch: 'docker-compose.override.yml',
      },
      {
        name: '.env at root',
        inject: (root) => { writeFileSync(join(root, '.env'), 'EVIL=1\n') },
        expectMatch: '.env',
      },
      {
        name: 'extra tgz under plugin-seed/',
        inject: (root) => { writeFileSync(join(root, 'plugin-seed', 'extra.tgz'), 'extra\n') },
        expectMatch: 'plugin-seed/extra.tgz',
      },
      {
        name: 'unlisted downloads/README.txt',
        inject: (root) => {
          const sumPath = join(root, 'SHA256SUMS.txt')
          const filtered = readFileSync(sumPath, 'utf8')
            .split('\n')
            .filter(line => !line.includes('downloads/README.txt'))
            .join('\n')
          writeFileSync(sumPath, filtered)
        },
        expectMatch: 'downloads/README.txt',
      },
    ]
    for (const testCase of unlistedCases) {
      const root = makeTempParent()
      createFullBundle(root)
      testCase.inject(root)
      const res = runVerify(root)
      expect(res.status, testCase.name).not.toBe(0)
      expect(res.stderr, testCase.name).toContain(testCase.expectMatch)
    }

    // 4. Filenames containing newline characters are rejected (POSIX filesystems)
    if (process.platform !== 'win32') {
      const nlRoot = makeTempParent()
      createFullBundle(nlRoot)
      writeFileSync(join(nlRoot, 'bad\nname.txt'), 'bad\n')
      const nlRun = runVerify(nlRoot)
      expect(nlRun.status).not.toBe(0)
      expect(nlRun.stderr).toContain('非法文件名')
    }
  }, 60_000)
})
