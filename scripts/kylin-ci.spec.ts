/** Immutable-source validation and the no-publication policy of the Kylin build workflow. */
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { load } from 'js-yaml'
import { expect, it, onTestFinished } from 'vitest'
import { inspectKylinCiArtifacts, kylinCiArtifactNames, parseKylinCiInputs, verifyKylinGuiInputs } from './kylin-ci.mjs'

const sourceCommit = 'a'.repeat(40)

it('accepts an immutable commit and distribution revision', () => {
  expect(parseKylinCiInputs(sourceCommit, '2')).toEqual({ sourceCommit, revision: '2' })
})

it.each([undefined, '', 'main', 'a'.repeat(39), 'A'.repeat(40), `${sourceCommit}\n`, '$(touch unwanted)'])
('rejects source text %j before calling Git', (value) => {
  expect(() => parseKylinCiInputs(value, '2')).toThrow(/complete lowercase 40-character commit SHA/u)
})

it.each([undefined, '', '0', '-1', '01', '2.0', '2\n', '2; echo unsafe', '9007199254740992'])
('rejects revision text %j before creating distribution filenames', (value) => {
  expect(() => parseKylinCiInputs(sourceCommit, value)).toThrow(/revision|DSH_KYLIN_REVISION/u)
})

it.each([
  ['x64', 'x86_64', 'amd64'],
  ['arm64', 'arm64', 'arm64'],
])('requires the native %s desktop packages and portable archive', (arch, appImageArch, debArch) => {
  expect(kylinCiArtifactNames('0.2.1-rc.2', arch, '2')).toEqual([
    `deepseek-harness-0.2.1-rc.2-kylin.2-${appImageArch}.AppImage`,
    `deepseek-harness_0.2.1-rc.2-kylin.2_${debArch}.deb`,
    `deepseek-harness-0.2.1-rc.2-kylin.2-${appImageArch}.AppImage.tar.gz`,
  ])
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
    { ...record, sourceDirty: true }, { ...record, checks: [] },
    { ...record, checks: [...record.checks, 'appimage-diagnostics-and-local-plugin-gui'] },
    { ...record, assets: [{ ...assets[0], sha256: 'd'.repeat(64) }] }]) {
    expect(() => { verifyKylinGuiInputs(changed, expected, assets) }).toThrow(/build record/u)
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
  on: Record<string, unknown>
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

function assertManualReadOnlyBuild(value: Workflow): void {
  expect(Object.keys(value.on)).toEqual(['workflow_dispatch'])
  expect(value.permissions).toEqual({ contents: 'read' })
  expect(Object.keys(value.jobs)).toEqual(['source', 'package'])
  for (const job of Object.values(value.jobs)) {
    expect(job.permissions).toBeUndefined()
    for (const step of job.steps) {
      expect(step.run ?? '').not.toMatch(/\$\{\{\s*inputs\./u)
      expect(step.run ?? '').not.toMatch(/gh release|git push|workflow run|npm publish/u)
      if (step.uses?.startsWith('actions/checkout@')) expect(step.with?.['persist-credentials']).toBe(false)
    }
  }
}

it('keeps dispatch-only builds credential-free and publishes only Actions artifacts', async () => {
  const value = await workflow()
  assertManualReadOnlyBuild(value)
  const source = value.jobs.source!
  const build = value.jobs.package!
  expect(source.steps).toContainEqual(expect.objectContaining({
    run: 'node scripts/kylin-ci.mjs validate',
    env: { KYLIN_SOURCE_COMMIT: '${{ inputs.source_commit }}', DSH_KYLIN_REVISION: '${{ inputs.revision }}' },
  }))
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
  const upload = build.steps.find(step => step.uses?.startsWith('actions/upload-artifact@'))!
  const native = build.steps.findIndex(step => step.run?.includes('smoke-kylin-native.mjs'))
  expect(native).toBeLessThan(build.steps.indexOf(upload))
  const deb = build.steps.findIndex(step => step.run?.includes('node scripts/kylin-ci.mjs deb-gui'))
  expect(deb).toBeGreaterThan(native)
  expect(deb).toBeLessThan(build.steps.indexOf(upload))
  expect(build.steps[deb]?.run).toContain('sudo apt-get install -y')
  expect(build.steps[deb]?.run).toContain('--deb "${candidates[0]}"')
  expect(build.steps[deb]?.run).not.toContain('--no-sandbox')
  expect(upload.with?.['if-no-files-found']).toBe('error')
  expect(upload.with?.['retention-days']).toBe(1)
  expect(upload.with?.path).toContain('*.AppImage')
  expect(upload.with?.path).toContain('*.AppImage.tar.gz')
  expect(upload.with?.path).toContain('kylin-build.json')
  expect(upload.with?.path).toContain('SHA256SUMS')
})

it('detects accidental automatic triggers, write permissions and shell interpolation', async () => {
  const value = await workflow()
  const automatic = structuredClone(value)
  automatic.on.push = {}
  expect(() => { assertManualReadOnlyBuild(automatic) }).toThrow()
  const writable = structuredClone(value)
  writable.permissions.contents = 'write'
  expect(() => { assertManualReadOnlyBuild(writable) }).toThrow()
  const interpolated = structuredClone(value)
  interpolated.jobs.source!.steps.push({ run: 'echo ${{ inputs.source_commit }}' })
  expect(() => { assertManualReadOnlyBuild(interpolated) }).toThrow()
})
