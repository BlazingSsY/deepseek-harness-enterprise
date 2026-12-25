/** Packaging rejects foreign runtimes and filesystems that caused unreadable Linux installers. */
import * as fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { writeEnterpriseEmbedResources, verifyEnterpriseEmbedResources } from '../scripts/enterprise-embed.mjs'
import { assertKylinBuildFilesystem, assertKylinBuildLibc, parseKylinPackageInvocation } from '../scripts/package-kylin.ts'

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, chmodSync: vi.fn(actual.chmodSync) }
})

describe('Kylin packaging preflight', () => {
  it.each(['x64', 'arm64'])('accepts the native Linux %s target', (arch) => {
    expect(parseKylinPackageInvocation([arch], 'linux', arch)).toEqual({ arch, skipBuild: false, skipPrepare: false })
  })

  it('rejects host and payload architecture mismatches before producing installers', () => {
    expect(() => parseKylinPackageInvocation(['x64'], 'darwin', 'arm64')).toThrow(/Linux x64 build host/u)
    expect(() => parseKylinPackageInvocation(['x64'], 'linux', 'arm64')).toThrow(/Linux x64 build host/u)
    expect(() => parseKylinPackageInvocation(['ia32'], 'linux', 'ia32')).toThrow(/unsupported architecture/u)
    expect(() => parseKylinPackageInvocation(['x64', 'arm64'], 'linux', 'x64')).toThrow(/expected one architecture/u)
  })

  it('accepts explicit stage reuse through the pnpm separator', () => {
    expect(parseKylinPackageInvocation(['x64', '--', '--skip-build'], 'linux', 'x64'))
      .toEqual({ arch: 'x64', skipBuild: true, skipPrepare: false })
    expect(parseKylinPackageInvocation(['--skip-prepare'], 'linux', 'arm64'))
      .toEqual({ arch: 'arm64', skipBuild: false, skipPrepare: true })
  })

  it('requires a glibc builder within the bundled runtime and Kylin compatibility range', () => {
    for (const version of ['2.28', '2.31']) expect(() => { assertKylinBuildLibc(version) }).not.toThrow()
    for (const version of [undefined, '2.27', '2.34', '3.0', 'musl']) {
      expect(() => { assertKylinBuildLibc(version) }).toThrow(/requires a glibc 2.28–2.31/u)
    }
  })

  it('checks file and directory modes without leaving probe files', () => {
    const directory = fs.mkdtempSync(join(tmpdir(), 'kylin-permissions-'))
    try {
      assertKylinBuildFilesystem(directory)
      expect(fs.readdirSync(directory)).toEqual([])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it('rejects a filesystem that ignores chmod and removes its probe', () => {
    const directory = fs.mkdtempSync(join(tmpdir(), 'kylin-permissions-'))
    try {
      vi.mocked(fs.chmodSync).mockImplementationOnce(() => undefined).mockImplementationOnce(() => undefined)
      expect(() => { assertKylinBuildFilesystem(directory) }).toThrow(/does not preserve Unix permissions/u)
      expect(fs.readdirSync(directory)).toEqual([])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it('reaches argument validation in a source checkout without built workspace libraries', () => {
    const directory = fs.mkdtempSync(join(tmpdir(), 'kylin-bootstrap-'))
    const repository = resolve(import.meta.dirname, '../../..')
    try {
      for (const file of [
        'apps/desktop/scripts/package-kylin.ts',
        'apps/desktop/scripts/desktop-build-paths.mjs',
        'apps/desktop/src/runtime-tree.ts',
        'apps/desktop/src/core-package-set.ts',
        'apps/desktop/src/release.ts',
        'apps/desktop/src/host-protocol.ts',
        'scripts/pnpm-invocation.ts',
      ]) {
        fs.mkdirSync(dirname(join(directory, file)), { recursive: true })
        fs.copyFileSync(join(repository, file), join(directory, file))
      }
      fs.writeFileSync(join(directory, 'package.json'), '{"type":"module"}\n')
      const semver = dirname(createRequire(import.meta.url).resolve('semver/package.json'))
      fs.cpSync(semver, join(directory, 'node_modules/semver'), { recursive: true })
      const result = spawnSync(process.execPath, [
        '--import', import.meta.resolve('tsx/esm'), join(directory, 'apps/desktop/scripts/package-kylin.ts'), 'x64', 'arm64',
      ], { encoding: 'utf8', timeout: 15_000, env: { PATH: process.env.PATH, NODE_OPTIONS: '' } })
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('Kylin package: expected one architecture')
      expect(result.stderr).not.toContain('ERR_MODULE_NOT_FOUND')
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('enterprise packaging inputs', () => {
  const key = ['k', 's60', 'private', 'fixture'].join('-')
  const local = { schema: 1, authBase: 'https://auth.intra.test/auth', gatewayBase: 'https://local.intra.test/v1', clientKey: key }
  const model = (id: string) => ({ id, contextLength: 64000, capabilities: { tools: true, image: false, reasoning: true } })

  function setup() {
    const root = fs.mkdtempSync(join(tmpdir(), 's60-embed-'))
    onTestFinished(() => { fs.rmSync(root, { recursive: true, force: true }) })
    const workspace = join(root, 'checkout')
    fs.mkdirSync(workspace)
    const localPath = join(workspace, 'enterprise.local.json')
    const runtime = join(root, 'target', 'runtime')
    const output = join(runtime, 'enterprise', 'enterprise.json')
    return { workspace, localPath, runtime, output }
  }

  it('T1 merges nonblank CI fields and selects model JSON, then file, then local models', async () => {
    const { localPath, runtime, output, workspace } = setup()
    fs.writeFileSync(localPath, JSON.stringify({ ...local, models: [model('local')] }))
    const file = join(workspace, 'models.json')
    const env = { DSH_ENTERPRISE_GATEWAY_BASE: 'https://ci.intra.test/v1', DSH_ENTERPRISE_AUTH_BASE: '  ',
      DSH_ENTERPRISE_MODELS_JSON: JSON.stringify([model('inline')]), DSH_ENTERPRISE_MODELS_FILE: file }
    const read = () => JSON.parse(fs.readFileSync(output, 'utf8')) as Record<string, unknown>
    await writeEnterpriseEmbedResources(runtime, env, localPath)
    expect(read()).toEqual({ ...local, gatewayBase: env.DSH_ENTERPRISE_GATEWAY_BASE, models: [model('inline')] })
    fs.writeFileSync(file, JSON.stringify([model('file')]))
    await writeEnterpriseEmbedResources(runtime, { ...env, DSH_ENTERPRISE_MODELS_JSON: ' ' }, localPath)
    expect(read().models).toEqual([model('file')])
    await writeEnterpriseEmbedResources(runtime, {}, localPath)
    expect(read()).toEqual({ ...local, models: [model('local')] })
  })

  it('T2 writes a CI-only installation under the target and leaves the checkout empty', async () => {
    const { localPath, runtime, output, workspace } = setup()
    await writeEnterpriseEmbedResources(runtime, { DSH_ENTERPRISE_AUTH_BASE: local.authBase,
      DSH_ENTERPRISE_GATEWAY_BASE: local.gatewayBase, DSH_ENTERPRISE_CLIENT_KEY: key }, localPath)
    expect(JSON.parse(fs.readFileSync(output, 'utf8'))).toEqual(local)
    expect(fs.readdirSync(workspace)).toEqual([])
  })

  it('T29 embeds a domain-based HTTPS configuration without port or IP literals', async () => {
    const { localPath, runtime, output } = setup()
    // Domain fixture addresses on the `.jz` custom intranet TLD; literals stay out of the
    // DSH_ENTERPRISE_* property assignments so verify-enterprise-embed only sees safe hosts.
    const domainAuthBase = 'https://harness.jz/auth'
    const domainGatewayBase = 'https://harness.jz/v1'
    const domainSsoAuthBase = 'https://sso.harness.jz/auth'
    const domain = {
      schema: 1,
      authBase: domainAuthBase,
      gatewayBase: domainGatewayBase,
      clientKey: key,
      models: [model('A')],
    }
    fs.writeFileSync(localPath, JSON.stringify(domain))
    await writeEnterpriseEmbedResources(runtime, {}, localPath)
    expect(JSON.parse(fs.readFileSync(output, 'utf8'))).toEqual(domain)
    expect(fs.readFileSync(output, 'utf8')).not.toMatch(/\b\d{1,3}(?:\.\d{1,3}){3}\b/u)

    const rotated = {
      ...domain,
      authBase: domainSsoAuthBase,
    }
    await writeEnterpriseEmbedResources(runtime, {
      DSH_ENTERPRISE_AUTH_BASE: rotated.authBase,
      DSH_ENTERPRISE_GATEWAY_BASE: rotated.gatewayBase,
      DSH_ENTERPRISE_CLIENT_KEY: key,
    }, localPath)
    expect(JSON.parse(fs.readFileSync(output, 'utf8'))).toEqual({ ...rotated, models: [model('A')] })
    expect(fs.readFileSync(output, 'utf8')).not.toMatch(/\b\d{1,3}(?:\.\d{1,3}){3}\b/u)
    await verifyEnterpriseEmbedResources(runtime)
  })

  it.each([
    ['gatewayBase', { ...local, gatewayBase: undefined }],
    ['authBase', { ...local, authBase: 'http://auth.intra.test' }],
    ['authBase', { ...local, authBase: 'broken' }],
    ['authBase', { ...local, authBase: 'https://user@auth.intra.test' }],
    ['gatewayBase', { ...local, gatewayBase: 'https://gw.intra.test?' }],
    ['gatewayBase', { ...local, gatewayBase: 'https://gw.intra.test#' }],
    ['clientKey', { ...local, clientKey: ' ' }],
    ['schema', { ...local, schema: 2 }],
    ['defaultModel', { ...local, defaultModel: 'disallowed' }],
    ['models', { ...local, models: [{ ...model('bad'), contextLength: 0 }] }],
    ['models', { ...local, models: [{ ...model('bad'), capabilities: { tools: 1, image: false, reasoning: true } }] }],
    ['models', { ...local, models: [{ ...model('bad'), extra: true }] }],
    ['JSON', '{"schema":1,"clientKey":' + JSON.stringify(key) + ' broken}'],
  ] as const)('T3 rejects invalid %s before writing, with a safe process diagnostic', (field, value) => {
    const { localPath, runtime, output } = setup()
    fs.writeFileSync(localPath, typeof value === 'string' ? value : JSON.stringify(value))
    const entry = new URL('../scripts/enterprise-embed.mjs', import.meta.url).href
    const script = 'const { writeEnterpriseEmbedResources } = await import(process.argv[1]);' +
      'await writeEnterpriseEmbedResources(process.argv[2], {}, process.argv[3])'
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, entry, runtime, localPath],
      { encoding: 'utf8', timeout: 10_000 })
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(field)
    expect(result.stdout + result.stderr).not.toContain('s60-private')
    expect(fs.existsSync(output)).toBe(false)
  })

  it('T3 reports malformed inline or file model lists without quoting their input', async () => {
    const { runtime, localPath, workspace, output } = setup()
    fs.writeFileSync(localPath, JSON.stringify(local))
    const malformed = '[' + JSON.stringify(key) + ' broken]'
    const file = join(workspace, 'models.json')
    fs.writeFileSync(file, malformed)
    for (const env of [{ DSH_ENTERPRISE_MODELS_JSON: malformed, DSH_ENTERPRISE_MODELS_FILE: file },
      { DSH_ENTERPRISE_MODELS_FILE: file }]) {
      const operation = writeEnterpriseEmbedResources(runtime, env, localPath)
      await expect(operation).rejects.toThrow(/models/iu)
      await expect(operation).rejects.not.toThrow(/s60-private/u)
    }
    expect(fs.existsSync(output)).toBe(false)
  })

  it('T4 emits canonical UTF-8 bytes on repeat and in a second target directory', async () => {
    const { localPath, runtime, output, workspace } = setup()
    const expected = JSON.stringify({ ...local, models: [model('A')] }, undefined, 2) + '\n'
    const expectedPolicy = fs.readFileSync(new URL('../../../packages/boot/app-boot/resources/default-policy.yml', import.meta.url))
    fs.writeFileSync(localPath, JSON.stringify({ models: [{ capabilities: { reasoning: true, image: false, tools: true },
      contextLength: 64000, id: 'A' }], clientKey: key, gatewayBase: local.gatewayBase, authBase: local.authBase, schema: 1 }))
    for (const target of [runtime, runtime, join(dirname(runtime), 'arm64', 'runtime')]) {
      await writeEnterpriseEmbedResources(target, {}, localPath)
      const directory = join(target, 'enterprise')
      expect(fs.readdirSync(directory).toSorted()).toEqual(['enterprise.json', 'policy.yml'])
      expect(fs.readFileSync(join(directory, 'enterprise.json')).equals(Buffer.from(expected))).toBe(true)
      expect(fs.readFileSync(join(directory, 'policy.yml')).equals(expectedPolicy)).toBe(true)
    }
    if (process.platform !== 'win32') {
      expect(fs.statSync(output).mode & 0o777).toBe(0o644)
      expect(fs.statSync(join(runtime, 'enterprise', 'policy.yml')).mode & 0o777).toBe(0o644)
    }
    expect(fs.readdirSync(workspace)).toEqual(['enterprise.local.json'])
  })

  it('S78 rejects missing or blank default system policy before writing outputs', async () => {
    const { localPath, runtime, output, workspace } = setup()
    fs.writeFileSync(localPath, JSON.stringify(local))
    const missingPolicy = join(workspace, 'missing-policy.yml')
    await expect(writeEnterpriseEmbedResources(runtime, {}, localPath, missingPolicy)).rejects.toThrow(/policy\.yml/u)
    const blankPolicy = join(workspace, 'blank-policy.yml')
    fs.writeFileSync(blankPolicy, '   \n')
    await expect(writeEnterpriseEmbedResources(runtime, {}, localPath, blankPolicy)).rejects.toThrow(/policy\.yml/u)
    expect(fs.existsSync(output)).toBe(false)
    expect(fs.existsSync(join(runtime, 'enterprise', 'policy.yml'))).toBe(false)
  })
})

it('T1–T4 uses the current inputs for fresh and reused targets before both smoke runs and the builder', () => {
  const repo = fs.mkdtempSync(join(tmpdir(), 's60-assembly-'))
  onTestFinished(() => { fs.rmSync(repo, { recursive: true, force: true }) })
  function put(file: string, text: string) {
    const path = join(repo, file)
    fs.mkdirSync(dirname(path), { recursive: true })
    fs.writeFileSync(path, text)
  }
  put('package.json', '{"type":"module"}')
  put('apps/desktop/package.json', '{"version":"0.0.0"}')
  put('apps/desktop/src/runtime-tree.ts', 'export async function verifyDesktopRuntime() { return {} }')
  put('packages/boot/app-boot/resources/default-policy.yml',
    fs.readFileSync(new URL('../../../packages/boot/app-boot/resources/default-policy.yml', import.meta.url), 'utf8'))
  put('scripts/pnpm-invocation.ts', [
    "import { fileURLToPath } from 'node:url'",
    "export function pnpmInvocation(args) { return { command: process.execPath, args: [fileURLToPath(new URL('./build-tool.mjs', import.meta.url)), ...args] } }",
  ].join('\n'))
  put('scripts/build-tool.mjs', [
    "import { cpSync } from 'node:fs'",
    "import { join } from 'node:path'",
    "if (process.env.DSH_ENTERPRISE_CLIENT_KEY) throw Error('packaging input forwarded to external tool')",
    "if (process.argv.includes('prepare:dsh') && !process.argv.includes('--defer-runtime-smoke')) throw Error('premature Host smoke')",
    "if (process.argv.includes('electron-builder')) {",
    "  const target = join(process.cwd(), '.desktop-build/targets/linux-x64')",
    "  cpSync(join(target, 'runtime'), join(target, 'artifacts/linux-unpacked/resources/runtime'), {recursive:true})",
    "  console.log('BUILDER_CALLED')",
    '}',
  ].join('\n'))
  put('apps/desktop/scripts/smoke-prepared-runtime.ts', [
    "import { readFileSync } from 'node:fs'",
    "import { join } from 'node:path'",
    'export async function smokePreparedRuntime(root, node, runtime) {',
    "  const input = JSON.parse(readFileSync(join(runtime, 'enterprise/enterprise.json'), 'utf8'))",
    "  if (input.gatewayBase !== process.env.DSH_ENTERPRISE_GATEWAY_BASE) throw Error('wrong smoke resource')",
    "  const policy = readFileSync(join(runtime, 'enterprise/policy.yml'), 'utf8')",
    "  const expectedPolicy = readFileSync(new URL('../../../packages/boot/app-boot/resources/default-policy.yml', import.meta.url), 'utf8')",
    "  if (policy !== expectedPolicy) throw Error('wrong smoke policy resource')",
    "  console.log('SMOKE_OK')",
    '}',
  ].join('\n'))
  for (const name of ['package-kylin.ts', 'enterprise-embed.mjs', 'desktop-build-paths.mjs']) {
    fs.copyFileSync(new URL('../scripts/' + name, import.meta.url), join(repo, 'apps/desktop/scripts', name))
  }
  put('assemble.mjs', [
    "import { assembleKylinPackage } from './apps/desktop/scripts/package-kylin.ts'",
    "import { desktopTargetBuildPaths } from './apps/desktop/scripts/desktop-build-paths.mjs'",
    "await assembleKylinPackage({ arch:'x64', skipBuild:true, skipPrepare:process.argv.includes('reuse') }, desktopTargetBuildPaths('linux-x64'))",
  ].join('\n'))
  const key = ['k', 's60', 'assembly', 'fixture'].join('-')
  const run = (mode: string, gatewayBase: string) => spawnSync(process.execPath, ['assemble.mjs', mode], {
    cwd: repo, encoding: 'utf8', timeout: 30_000, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      DSH_ENTERPRISE_AUTH_BASE: 'https://auth.intra.test', DSH_ENTERPRISE_GATEWAY_BASE: gatewayBase, DSH_ENTERPRISE_CLIENT_KEY: key },
  })
  for (const mode of ['fresh', 'reuse']) {
    const result = run(mode, 'https://' + mode + '.intra.test')
    expect(result.error).toBeUndefined()
    expect((result.stdout + result.stderr).includes(key)).toBe(false)
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout.match(/SMOKE_OK|BUILDER_CALLED/gu)).toEqual(['SMOKE_OK', 'BUILDER_CALLED', 'SMOKE_OK'])
  }
  const rejected = run('reuse', '')
  expect(rejected.status).toBe(1)
  expect((rejected.stdout + rejected.stderr).includes(key)).toBe(false)
  expect(rejected.stderr).toContain('gatewayBase')
  expect(rejected.stdout).not.toContain('BUILDER_CALLED')
}, 60_000)
