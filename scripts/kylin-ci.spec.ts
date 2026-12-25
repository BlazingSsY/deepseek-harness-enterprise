/** Immutable-source validation and the no-publication policy of the Kylin build workflow. */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { load } from 'js-yaml'
import { expect, it, onTestFinished } from 'vitest'
import { inspectKylinCiArtifacts, kylinCiArtifactNames, parseKylinCiInputs, verifyKylinGuiInputs } from './kylin-ci.mjs'

const sourceCommit = 'a'.repeat(40)

it('accepts an immutable commit with an optional distribution revision', () => {
  expect(parseKylinCiInputs(sourceCommit, '2')).toEqual({ sourceCommit, revision: '2' })
  expect(parseKylinCiInputs(sourceCommit, '')).toEqual({ sourceCommit, revision: '' })
  expect(parseKylinCiInputs(sourceCommit, undefined)).toEqual({ sourceCommit, revision: '' })
})

it.each([undefined, '', 'main', 'a'.repeat(39), 'A'.repeat(40), `${sourceCommit}\n`, '$(touch unwanted)'])
('rejects source text %j before calling Git', (value) => {
  expect(() => parseKylinCiInputs(value, '2')).toThrow(/complete lowercase 40-character commit SHA/u)
})

it.each([' ', 'kylin', '0', '-1', '01', '2.0', '2\n', '2; echo unsafe', '9007199254740992'])
('rejects revision text %j before creating distribution filenames', (value) => {
  expect(() => parseKylinCiInputs(sourceCommit, value)).toThrow(/revision|DSH_KYLIN_REVISION/u)
})

it.each([
  ['x64', 'x86_64', 'amd64'],
  ['arm64', 'arm64', 'arm64'],
])('requires the native %s desktop packages and portable archive', (arch, appImageArch, debArch) => {
  expect(kylinCiArtifactNames('0.2.1-rc.2', arch, '2')).toEqual([
    `jz-harness-0.2.1-rc.2-kylin.2-${appImageArch}.AppImage`,
    `jz-harness_0.2.1-rc.2-kylin.2_${debArch}.deb`,
    `jz-harness-0.2.1-rc.2-kylin.2-${appImageArch}.AppImage.tar.gz`,
  ])
  for (const fixedRevision of ['', undefined] as const) {
    expect(kylinCiArtifactNames('0.1.2', arch, fixedRevision)).toEqual([
      `jz-harness-0.1.2-kylin-${appImageArch}.AppImage`,
      `jz-harness_0.1.2-kylin_${debArch}.deb`,
      `jz-harness-0.1.2-kylin-${appImageArch}.AppImage.tar.gz`,
    ])
  }
})

it('rejects architecture and version text that cannot identify a native archive', () => {
  expect(() => kylinCiArtifactNames('../0.2.1', 'x64', '2')).toThrow(/invalid application version/u)
  expect(() => kylinCiArtifactNames('0.2.1-rc.2', 'all', '2')).toThrow(/architecture/u)
})

it('qualifies only the recorded source, target and exact output bytes', () => {
  const expected = { sourceCommit, revision: '2', arch: 'arm64', version: '0.2.1-rc.2', lockfileSha256: 'b'.repeat(64) }
  const assets = [{ name: 'final.AppImage', bytes: 12, sha256: 'c'.repeat(64) }]
  const record = { schemaVersion: 1, sourceCommit, sourceDirty: false, distributionRevision: 2,
    architecture: 'arm64', applicationVersion: expected.version, lockfileSha256: expected.lockfileSha256,
    checks: ['official-artifacts-build', 'packaged-runtime-smoke', 'build:check'], assets }
  expect(() => { verifyKylinGuiInputs(record, expected, assets) }).not.toThrow()
  for (const changed of [null, { ...record, sourceCommit: 'd'.repeat(40) }, { ...record, architecture: 'x64' },
    { ...record, distributionRevision: null },
    { ...record, sourceDirty: true }, { ...record, checks: [] },
    { ...record, checks: [...record.checks, 'appimage-diagnostics-and-local-plugin-gui'] },
    { ...record, assets: [{ ...assets[0], sha256: 'd'.repeat(64) }] }]) {
    expect(() => { verifyKylinGuiInputs(changed, expected, assets) }).toThrow(/build record/u)
  }
  const fixedExpected = { sourceCommit, revision: '', arch: 'arm64', version: '0.1.2', lockfileSha256: 'b'.repeat(64) }
  const fixedExpectedOmitted = { sourceCommit, arch: 'arm64', version: '0.1.2', lockfileSha256: 'b'.repeat(64) }
  const fixedRecord = { ...record, applicationVersion: '0.1.2', distributionRevision: null }
  expect(() => { verifyKylinGuiInputs(fixedRecord, fixedExpected, assets) }).not.toThrow()
  expect(() => { verifyKylinGuiInputs(fixedRecord, fixedExpectedOmitted, assets) }).not.toThrow()
  expect(() => { verifyKylinGuiInputs(fixedRecord, { ...fixedExpected, revision: undefined }, assets) }).not.toThrow()
  for (const invalidFixedRevision of [0, undefined, 2]) {
    expect(() => {
      verifyKylinGuiInputs({ ...fixedRecord, distributionRevision: invalidFixedRevision }, fixedExpected, assets)
    }).toThrow(/build record/u)
  }
  const appImagePassed = { ...record, checks: [...record.checks, 'appimage-diagnostics-and-local-plugin-gui'] }
  expect(() => { verifyKylinGuiInputs(appImagePassed, expected, assets, true) }).not.toThrow()
  expect(() => { verifyKylinGuiInputs(record, expected, assets, true) }).toThrow(/build record/u)
  expect(() => { verifyKylinGuiInputs({ ...appImagePassed,
    checks: [...appImagePassed.checks, 'deb-diagnostics-and-local-plugin-gui'] }, expected, assets, true) }).toThrow(/build record/u)
})

async function artifactDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-kylin-ci-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  return directory
}

it('records each required file size and SHA-256 from its bytes', async () => {
  const directory = await artifactDirectory()
  const names = kylinCiArtifactNames('0.2.1-rc.2', 'arm64', '2')
  const contents = [Buffer.from('AppImage\0payload'), Buffer.from('DEB\0payload'), Buffer.from('portable\0payload')]
  for (const [index, name] of names.entries()) await writeFile(join(directory, name), contents[index]!)
  expect(await inspectKylinCiArtifacts(directory, names)).toEqual(names.map((name, index) => ({
    name, bytes: contents[index]!.length, sha256: createHash('sha256').update(contents[index]!).digest('hex'),
  })))
})

it('refuses incomplete, empty, directory and parent-path outputs', async () => {
  const directory = await artifactDirectory()
  await expect(inspectKylinCiArtifacts(directory, ['missing.AppImage'])).rejects.toThrow()
  await writeFile(join(directory, 'empty.AppImage'), '')
  await expect(inspectKylinCiArtifacts(directory, ['empty.AppImage'])).rejects.toThrow(/nonempty regular file/u)
  await mkdir(join(directory, 'directory.AppImage'))
  await expect(inspectKylinCiArtifacts(directory, ['directory.AppImage'])).rejects.toThrow(/nonempty regular file/u)
  await expect(inspectKylinCiArtifacts(directory, ['../outside.AppImage'])).rejects.toThrow(/basename/u)
})

it.skipIf(process.platform === 'win32')('rejects symlinks instead of hashing files outside the artifact directory', async () => {
  const directory = await artifactDirectory()
  await writeFile(join(directory, 'actual.AppImage'), 'bytes')
  await symlink('actual.AppImage', join(directory, 'linked.AppImage'))
  await expect(inspectKylinCiArtifacts(directory, ['linked.AppImage'])).rejects.toThrow(/nonempty regular file/u)
})

interface Step {
  uses?: string
  run?: string
  env?: Record<string, string>
  with?: Record<string, unknown>
}

interface Workflow {
  'run-name'?: string
  concurrency?: { group?: string }
  on: {
    workflow_dispatch?: {
      inputs?: Record<string, { required?: boolean; default?: string }>
    }
    [key: string]: unknown
  }
  permissions: Record<string, string>
  jobs: Record<string, {
    needs?: string
    'runs-on': string
    permissions?: Record<string, string>
    strategy?: { 'fail-fast': boolean; matrix: { include: Array<{ arch: string; runner: string }> } }
    steps: Step[]
  }>
}

async function workflow(): Promise<Workflow> {
  return load(await readFile(new URL('../.github/workflows/kylin-package.yml', import.meta.url), 'utf8')) as Workflow
}

it('trusts only the mounted workspace at system scope for the Bullseye builder', async () => {
  const dockerfile = await readFile(new URL('../apps/desktop/scripts/Dockerfile.kylin', import.meta.url), 'utf8')
  const registrations = dockerfile.split('\n').filter(line => line.includes('safe.directory'))
  expect(registrations).toEqual(['RUN git config --system --add safe.directory /workspace'])
})

function assertManualDraftReleaseBuild(value: Workflow): void {
  expect(Object.keys(value.on)).toEqual(['workflow_dispatch'])
  expect(value.permissions).toEqual({ contents: 'write' })
  expect(Object.keys(value.jobs)).toEqual(['source', 'package'])
  for (const job of Object.values(value.jobs)) {
    expect(job.permissions).toBeUndefined()
    for (const step of job.steps) {
      const run = step.run ?? ''
      expect(step.uses ?? '').not.toMatch(/^actions\/upload-artifact(?:@|$)/u)
      expect(run).not.toMatch(/\$\{\{\s*inputs\./u)
      expect(run).not.toMatch(/git push|workflow run|npm publish/u)
      if (/\bgh\s+release\s+(?:create|edit)\b/u.test(run)) expect(run).toMatch(/--draft\b/u)
      if (step.env?.GH_TOKEN !== undefined) expect(step.env.GH_TOKEN).toBe('${{ secrets.GITHUB_TOKEN }}')
      if (step.uses?.startsWith('actions/checkout@')) expect(step.with?.['persist-credentials']).toBe(false)
    }
  }
}

it('keeps dispatch-only builds credential-free and uploads verified assets only to a Draft Release', async () => {
  const value = await workflow()
  assertManualDraftReleaseBuild(value)
  expect(value.on.workflow_dispatch?.inputs?.revision?.required).toBe(false)
  expect(value.on.workflow_dispatch?.inputs?.revision?.default).toBe('')
  expect(value['run-name']).toBe("Kylin ${{ inputs.revision || 'kylin' }} from ${{ inputs.source_commit }}")
  expect(value.concurrency?.group).toBe("kylin-package-${{ inputs.revision || 'fixed-kylin' }}")
  const source = value.jobs.source!
  const build = value.jobs.package!
  expect(source.steps).toContainEqual(expect.objectContaining({
    run: 'node scripts/kylin-ci.mjs validate',
    env: { KYLIN_SOURCE_COMMIT: '${{ inputs.source_commit }}', DSH_KYLIN_REVISION: '${{ inputs.revision }}' },
  }))
  const draftStep = source.steps.find(step => step.run?.includes('gh release create'))
  expect(draftStep).toBeDefined()
  expect(draftStep?.env?.GH_TOKEN).toBe('${{ secrets.GITHUB_TOKEN }}')
  expect(draftStep?.run).toContain('--draft')
  expect(draftStep?.run).toContain('--target "$SOURCE_COMMIT"')
  expect(draftStep?.run).toContain('gh release delete "$TAG"')
  expect(build.needs).toBe('source')
  expect(build['runs-on']).toBe('${{ matrix.runner }}')
  expect(build.strategy).toEqual({ 'fail-fast': false, matrix: { include: [
    { arch: 'x64', runner: 'ubuntu-24.04' }, { arch: 'arm64', runner: 'ubuntu-24.04-arm' },
  ] } })
  expect(build.steps[0]?.with).toMatchObject({ ref: '${{ needs.source.outputs.source_commit }}', 'fetch-depth': 0 })
  const commands = build.steps.flatMap(step => step.run === undefined ? [] : [step.run])
  expect(commands[0]).toBe('node scripts/kylin-ci.mjs verify-source')
  expect(commands[1]).toContain('--file apps/desktop/scripts/Dockerfile.kylin')
  expect(commands[2]).toContain('dsh-kylin-builder node scripts/kylin-ci.mjs build')
  expect(commands[2]).not.toMatch(/(?:GH|GITHUB)_TOKEN|--privileged|--network host/u)
  expect(commands[3]).toBe('sudo chown -R "$(id -u):$(id -g)" "$GITHUB_WORKSPACE"')
  expect(commands[4]).toBe('node apps/web/node_modules/playwright/cli.js install --with-deps chromium')
  expect(commands[5]).toBe('node scripts/kylin-ci.mjs gui')
  expect(commands[6]).toContain('xvfb-run --auto-servernum node apps/desktop/scripts/smoke-kylin-native.mjs')
  expect(commands[6]).not.toContain('--no-sandbox')
  expect(build.steps.some(step => step.uses?.startsWith('actions/upload-artifact'))).toBe(false)
  const upload = build.steps.find(step =>
    step.run?.includes('gh release upload') && step.run.includes('SHA256SUMS-${arch}.txt'))!
  expect(upload).toBeDefined()
  const native = build.steps.findIndex(step => step.run?.includes('smoke-kylin-native.mjs'))
  expect(native).toBeLessThan(build.steps.indexOf(upload))
  const deb = build.steps.findIndex(step => step.run?.includes('node scripts/kylin-ci.mjs deb-gui'))
  expect(deb).toBeGreaterThan(native)
  expect(deb).toBeLessThan(build.steps.indexOf(upload))
  expect(build.steps[deb]?.run).toContain('sudo apt-get install -y')
  expect(build.steps[deb]?.run).toContain('--deb "${candidates[0]}"')
  expect(build.steps[deb]?.run).not.toContain('--no-sandbox')
  expect(upload.env?.GH_TOKEN).toBe('${{ secrets.GITHUB_TOKEN }}')
  expect(upload.env?.DRAFT_RELEASE_TAG).toBe('${{ needs.source.outputs.draft_release_tag }}')
  expect(upload.run).toContain('--clobber')
  expect(upload.run).toContain('*.AppImage')
  expect(upload.run).toContain('*.AppImage.tar.gz')
  expect(upload.run).toContain('*.deb')
  expect(upload.run).toContain('kylin-build.json')
  expect(upload.run).toContain('SHA256SUMS')
  expect(upload.run).toContain('kylin-build-${arch}.json')
  expect(upload.run).toContain('SHA256SUMS-${arch}.txt')
})

it('detects accidental automatic triggers, extra permissions, upload-artifact misuse and shell interpolation', async () => {
  const value = await workflow()
  const automatic = structuredClone(value)
  automatic.on.push = {}
  expect(() => { assertManualDraftReleaseBuild(automatic) }).toThrow()
  const extraPermission = structuredClone(value)
  extraPermission.permissions.packages = 'write'
  expect(() => { assertManualDraftReleaseBuild(extraPermission) }).toThrow()
  const withUploadArtifact = structuredClone(value)
  withUploadArtifact.jobs.package!.steps.push({ uses: 'actions/upload-artifact@v7.0.1' })
  expect(() => { assertManualDraftReleaseBuild(withUploadArtifact) }).toThrow()
  const nonDraftRelease = structuredClone(value)
  nonDraftRelease.jobs.source!.steps.push({ run: 'gh release create v1.0.0' })
  expect(() => { assertManualDraftReleaseBuild(nonDraftRelease) }).toThrow()
  const interpolated = structuredClone(value)
  interpolated.jobs.source!.steps.push({ run: 'echo ${{ inputs.source_commit }}' })
  expect(() => { assertManualDraftReleaseBuild(interpolated) }).toThrow()
})

async function isolatedKylinCiCheckout(): Promise<string> {
  const root = await artifactDirectory()
  const repo = resolve(import.meta.dirname, '..')
  for (const file of [
    'scripts/kylin-ci.mjs',
    'scripts/kylin-distribution-version.mjs',
    'apps/desktop/scripts/desktop-build-paths.mjs',
  ]) {
    await mkdir(join(root, file, '..'), { recursive: true })
    await cp(join(repo, file), join(root, file))
  }
  await writeFile(join(root, 'package.json'), '{"type":"module"}\n')
  return root
}

interface BuildProbeResult {
  commands: Array<{ args: string[]; env: Record<string, string | undefined> }>
  logs: string[]
}

function runBuildProbe(
  entryUrl: string,
  env: NodeJS.ProcessEnv,
  localEnterprisePath: string,
  directory: string,
  rejectTarget = false,
): { status: number | null; stdout: string; stderr: string } {
  const probeScript = `
    import { build, parseKylinCiInputs, kylinCiArtifactNames } from ${JSON.stringify(entryUrl)}
    const commands = []
    const logs = []
    await build(parseKylinCiInputs(${JSON.stringify(sourceCommit)}, '2'), {
      env: process.env,
      localEnterprisePath: ${JSON.stringify(localEnterprisePath)},
      resolveBuildTarget: () => {
        if (${String(rejectTarget)}) throw new Error('target resolution must not run before preflight')
        return {
          arch: 'x64',
          version: '0.2.2-rc.1',
          names: kylinCiArtifactNames('0.2.2-rc.1', 'x64', '2'),
          directory: ${JSON.stringify(directory)},
        }
      },
      verifyBuildSource: () => undefined,
      readLockfileDigest: () => ${JSON.stringify('c'.repeat(64))},
      runCommand: (args, runEnv) => {
        commands.push({
          args,
          env: {
            DSH_ENTERPRISE_AUTH_BASE: runEnv.DSH_ENTERPRISE_AUTH_BASE,
            DSH_ENTERPRISE_GATEWAY_BASE: runEnv.DSH_ENTERPRISE_GATEWAY_BASE,
            DSH_ENTERPRISE_CLIENT_KEY: runEnv.DSH_ENTERPRISE_CLIENT_KEY,
            DSH_ENTERPRISE_MODELS_JSON: runEnv.DSH_ENTERPRISE_MODELS_JSON,
            DSH_ENTERPRISE_MODELS_FILE: runEnv.DSH_ENTERPRISE_MODELS_FILE,
            DSH_ENTERPRISE_CA_CERT: runEnv.DSH_ENTERPRISE_CA_CERT,
            DSH_ENTERPRISE_CA_CERT_FILE: runEnv.DSH_ENTERPRISE_CA_CERT_FILE,
          },
        })
      },
      finalizeBuild: async () => undefined,
      writeLog: (text) => { logs.push(text) },
    })
    process.stdout.write(JSON.stringify({ commands, logs }))
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', probeScript], {
    encoding: 'utf8',
    timeout: 15_000,
    env: { ...env, PATH: process.env.PATH },
  })
  expect(result.error).toBeUndefined()
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

function runPreflightProbe(entryUrl: string, env: NodeJS.ProcessEnv, localEnterprisePath: string) {
  const script = `
    import { preflightKylinEnterpriseEmbed } from ${JSON.stringify(entryUrl)}
    preflightKylinEnterpriseEmbed(process.env, ${JSON.stringify(localEnterprisePath)})
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 15_000,
    env: { ...env, PATH: process.env.PATH },
  })
  expect(result.error).toBeUndefined()
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

it('desktop-app-T11 passes enterprise variables to packaging and masks the key in CI logs', async () => {
  const directory = await artifactDirectory()
  const entryUrl = new URL('./kylin-ci.mjs', import.meta.url).href
  const missingLocalPath = join(directory, 'enterprise.local.json')
  const fixtureKey = ['k', 's62', 'masked', 'fixture'].join('-')
  const baseEnv: NodeJS.ProcessEnv = {
    KYLIN_BUILD_ARCH: 'x64',
    DSH_ENTERPRISE_AUTH_BASE: 'https://sso.intra.test/auth',
    DSH_ENTERPRISE_GATEWAY_BASE: 'https://gw.intra.test/v1',
    DSH_ENTERPRISE_CLIENT_KEY: fixtureKey,
    DSH_ENTERPRISE_MODELS_JSON: '[]',
  }

  const ciRun = runBuildProbe(entryUrl, { ...baseEnv, CI: 'true' }, missingLocalPath, directory)
  expect(ciRun.status, ciRun.stderr).toBe(0)
  const ciResult = JSON.parse(ciRun.stdout) as BuildProbeResult
  const packageCall = ciResult.commands.find(call => call.args[0] === 'run' && call.args[1] === 'package:kylin:x64')
  expect(packageCall).toBeDefined()
  expect(packageCall!.env.DSH_ENTERPRISE_AUTH_BASE).toBe('https://sso.intra.test/auth')
  expect(packageCall!.env.DSH_ENTERPRISE_GATEWAY_BASE).toBe('https://gw.intra.test/v1')
  expect(packageCall!.env.DSH_ENTERPRISE_CLIENT_KEY).toBe(fixtureKey)
  expect(packageCall!.env.DSH_ENTERPRISE_MODELS_JSON).toBe('[]')
  const vitestCall = ciResult.commands.find(call => call.args[0] === 'exec' && call.args[1] === 'vitest')
  expect(vitestCall?.args).toContain('scripts/kylin-package-workflow.spec.ts')
  // Install, build, tests, checks, and doc-sync run without any plaintext enterprise secret.
  const nonPackageCalls = ciResult.commands.filter(call =>
    !(call.args[0] === 'run' && call.args[1] === 'package:kylin:x64'))
  expect(nonPackageCalls.length).toBeGreaterThan(1)
  for (const call of nonPackageCalls) {
    expect(call.env.DSH_ENTERPRISE_AUTH_BASE).toBeUndefined()
    expect(call.env.DSH_ENTERPRISE_GATEWAY_BASE).toBeUndefined()
    expect(call.env.DSH_ENTERPRISE_CLIENT_KEY).toBeUndefined()
    expect(call.env.DSH_ENTERPRISE_MODELS_JSON).toBeUndefined()
    expect(call.env.DSH_ENTERPRISE_MODELS_FILE).toBeUndefined()
  }
  const installCall = ciResult.commands.find(call => call.args[0] === 'install')
  expect(installCall?.env.DSH_ENTERPRISE_CLIENT_KEY).toBeUndefined()

  expect(ciResult.logs).toContain(`::add-mask::${fixtureKey}\n`)
  const visibleLogs = ciResult.logs.filter(line => !line.startsWith('::add-mask::')).join('')
  expect(visibleLogs).toContain('<REDACTED>')
  expect(visibleLogs).not.toContain(fixtureKey)

  const localRun = runBuildProbe(entryUrl, baseEnv, missingLocalPath, directory)
  expect(localRun.status, localRun.stderr).toBe(0)
  const localResult = JSON.parse(localRun.stdout) as BuildProbeResult
  expect(localResult.logs.join('')).toContain('<REDACTED>')
  expect(localResult.logs.join('')).not.toContain(fixtureKey)
})

it('desktop-app-T12 treats an empty gateway variable as missing before starting packaging', async () => {
  const checkout = await isolatedKylinCiCheckout()
  const entryUrl = new URL('./kylin-ci.mjs', import.meta.url).href
  const fixtureKey = ['k', 's62', 'empty', 'gw'].join('-')

  const probe = runBuildProbe(entryUrl, {
    CI: 'true',
    KYLIN_BUILD_ARCH: 'x64',
    DSH_ENTERPRISE_AUTH_BASE: 'https://sso.intra.test/auth',
    DSH_ENTERPRISE_GATEWAY_BASE: '',
    DSH_ENTERPRISE_CLIENT_KEY: fixtureKey,
  }, join(checkout, 'apps/desktop/enterprise.local.json'), checkout, true)
  expect(probe.status).not.toBe(0)
  expect(probe.stderr).toMatch(/gatewayBase.*DSH_ENTERPRISE_GATEWAY_BASE/u)
  expect(probe.stdout + probe.stderr).not.toContain(fixtureKey)
  expect(probe.stderr).not.toContain('target resolution must not run')

  const cli = spawnSync(process.execPath, [join(checkout, 'scripts/kylin-ci.mjs'), 'build'], {
    encoding: 'utf8',
    timeout: 15_000,
    env: {
      PATH: '',
      KYLIN_SOURCE_COMMIT: sourceCommit,
      DSH_KYLIN_REVISION: '2',
      KYLIN_BUILD_ARCH: 'x64',
      DSH_ENTERPRISE_AUTH_BASE: 'https://sso.intra.test/auth',
      DSH_ENTERPRISE_GATEWAY_BASE: '   ',
      DSH_ENTERPRISE_CLIENT_KEY: fixtureKey,
    },
  })
  expect(cli.error).toBeUndefined()
  expect(cli.status).not.toBe(0)
  expect(cli.stderr).toMatch(/gatewayBase.*DSH_ENTERPRISE_GATEWAY_BASE/u)
  expect(cli.stdout + cli.stderr).not.toContain(fixtureKey)
})

it('desktop-app-T13 exits nonzero naming clientKey without invoking packaging commands when key is missing', async () => {
  const checkout = await isolatedKylinCiCheckout()
  const entryUrl = new URL('./kylin-ci.mjs', import.meta.url).href

  const probe = runBuildProbe(entryUrl, {
    CI: 'true',
    KYLIN_BUILD_ARCH: 'x64',
    DSH_ENTERPRISE_AUTH_BASE: 'https://sso.intra.test/auth',
    DSH_ENTERPRISE_GATEWAY_BASE: 'https://gw.intra.test/v1',
  }, join(checkout, 'apps/desktop/enterprise.local.json'), checkout, true)
  expect(probe.status).not.toBe(0)
  expect(probe.stderr).toMatch(/clientKey.*DSH_ENTERPRISE_CLIENT_KEY/u)
  expect(probe.stderr).not.toContain('target resolution must not run')

  const cli = spawnSync(process.execPath, [join(checkout, 'scripts/kylin-ci.mjs'), 'build'], {
    encoding: 'utf8',
    timeout: 15_000,
    env: {
      PATH: '',
      KYLIN_SOURCE_COMMIT: sourceCommit,
      DSH_KYLIN_REVISION: '2',
      KYLIN_BUILD_ARCH: 'x64',
      DSH_ENTERPRISE_AUTH_BASE: 'https://sso.intra.test/auth',
      DSH_ENTERPRISE_GATEWAY_BASE: 'https://gw.intra.test/v1',
    },
  })
  expect(cli.error).toBeUndefined()
  expect(cli.status).toBe(1)
  expect(cli.stderr).toMatch(/clientKey.*DSH_ENTERPRISE_CLIENT_KEY/u)
  expect(cli.stdout).toBe('')
})

it('rejects malformed enterprise JSON or multiline clientKey values without echoing secret text', async () => {
  const directory = await artifactDirectory()
  const entryUrl = new URL('./kylin-ci.mjs', import.meta.url).href
  const missingLocalPath = join(directory, 'enterprise.local.json')
  const leakedMarker = ['k', 's62', 'malformed', 'secret'].join('-')

  const badModels = runPreflightProbe(entryUrl, {
    DSH_ENTERPRISE_AUTH_BASE: 'https://sso.intra.test/auth',
    DSH_ENTERPRISE_GATEWAY_BASE: 'https://gw.intra.test/v1',
    DSH_ENTERPRISE_CLIENT_KEY: leakedMarker,
    DSH_ENTERPRISE_MODELS_JSON: `[{"id":${JSON.stringify(leakedMarker)} broken}]`,
  }, missingLocalPath)
  expect(badModels.status).not.toBe(0)
  expect(badModels.stderr).toMatch(/models JSON \(DSH_ENTERPRISE_MODELS_JSON\)/u)
  expect(badModels.stdout + badModels.stderr).not.toContain(leakedMarker)

  const multilineKey = runPreflightProbe(entryUrl, {
    DSH_ENTERPRISE_AUTH_BASE: 'https://sso.intra.test/auth',
    DSH_ENTERPRISE_GATEWAY_BASE: 'https://gw.intra.test/v1',
    DSH_ENTERPRISE_CLIENT_KEY: `${leakedMarker}\n::error::injected`,
  }, missingLocalPath)
  expect(multilineKey.status).not.toBe(0)
  expect(multilineKey.stderr).toMatch(/clientKey.*DSH_ENTERPRISE_CLIENT_KEY/u)
  expect(multilineKey.stdout + multilineKey.stderr).not.toContain(leakedMarker)

  const badAuth = runPreflightProbe(entryUrl, {
    DSH_ENTERPRISE_AUTH_BASE: 'http://sso.intra.test/auth',
    DSH_ENTERPRISE_GATEWAY_BASE: 'https://gw.intra.test/v1',
    DSH_ENTERPRISE_CLIENT_KEY: leakedMarker,
  }, missingLocalPath)
  expect(badAuth.status).not.toBe(0)
  expect(badAuth.stderr).toMatch(/authBase.*DSH_ENTERPRISE_AUTH_BASE/u)

  const badCa = runPreflightProbe(entryUrl, {
    DSH_ENTERPRISE_AUTH_BASE: 'https://sso.intra.test/auth',
    DSH_ENTERPRISE_GATEWAY_BASE: 'https://gw.intra.test/v1',
    DSH_ENTERPRISE_CLIENT_KEY: leakedMarker,
    DSH_ENTERPRISE_CA_CERT: 'not-a-valid-pem-certificate',
  }, missingLocalPath)
  expect(badCa.status).not.toBe(0)
  expect(badCa.stderr).toMatch(/caCert.*DSH_ENTERPRISE_CA_CERT/u)
  expect(badCa.stdout + badCa.stderr).not.toContain(leakedMarker)
})
