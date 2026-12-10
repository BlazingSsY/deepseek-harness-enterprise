import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execa } from 'execa'
import { describe, expect, it, onTestFinished } from 'vitest'
import { materializeTlsFixture } from '../../../packages/host/webserver/tests/tls-fixture.ts'
import { testProfileResolution } from './profiles/headless/tests/profile-resolution.ts'

/**
 * Keyless source-launch and profile-resolution checks through the production
 * tsx ESM-only entry. The Node compatibility matrix runs this file without a
 * build; source tool execution with native/generated dependencies belongs to
 * the build-backed source-tool suite.
 */

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
const dshSourceBin = 'apps/cli/src/bin.ts'

describe('dsh SOURCE launcher (node --import tsx/esm)', () => {
  testProfileResolution('src')

  it('launches the source CLI without building', async () => {
    const rootPackage = JSON.parse(await readFile(new URL('../../../package.json', import.meta.url), 'utf8')) as {
      readonly scripts?: Record<string, string>
    }
    expect(rootPackage.scripts?.dsh).toBe('node --use-system-ca --import tsx/esm apps/cli/src/bin.ts')
  })

  it.skipIf(process.platform !== 'linux')('account-T40 loads system CAs through the npm-style CLI entry', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-cli-trust-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const { caFile } = await materializeTlsFixture(directory)
    const emptyTrustDir = join(directory, 'empty-trust')
    await mkdir(emptyTrustDir)
    const observer = join(directory, 'check-trust.mjs')
    await writeFile(observer, `
import { X509Certificate } from 'node:crypto'
import { readFileSync, writeSync } from 'node:fs'
import { getCACertificates } from 'node:tls'
process.on('exit', () => {
  const fingerprint = new X509Certificate(readFileSync(process.env.SSL_CERT_FILE)).fingerprint256
  writeSync(2, 'system CA trusted: ' + getCACertificates().some(cert => new X509Certificate(cert).fingerprint256 === fingerprint))
})
`)
    const result = await execa(process.execPath, ['--import', 'tsx/esm', '--import', pathToFileURL(observer).href, dshSourceBin, '--version'], {
      cwd: repoRoot,
      env: { ...process.env, SSL_CERT_FILE: caFile, SSL_CERT_DIR: emptyTrustDir, NODE_OPTIONS: undefined, NODE_EXTRA_CA_CERTS: undefined },
      timeout: 25_000,
    })
    expect(result.stderr).toContain('system CA trusted: true')
  }, 30_000)

  it('boots the source entry and requires a profile', async () => {
    const result = await execa(process.execPath, ['--import', 'tsx/esm', dshSourceBin], {
      cwd: repoRoot,
      input: '',
      timeout: 25_000,
      killSignal: 'SIGKILL',
      reject: false,
    })
    if (result.timedOut) {
      throw new Error(`dsh source launch did not exit within 25s. stdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
    }
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('--profile <name> is required')
    expect(result.stdout).toBe('')
  }, 30_000)
})
