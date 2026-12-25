/** Explicit probes report useful fixed classes without disclosing deployment values. */

import { Context } from '@deepseek-ai/cordis'
import { expect, it, onTestFinished } from 'vitest'
import LlmRuntime, { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import { createLaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import { SandboxProvider } from '@deepseek-ai/dsh-sandbox'
import type { ConfinedArgv, SandboxBackendName } from '@deepseek-ai/dsh-sandbox'
import Diagnostics from '../src/index.ts'

/** Register a route whose model transport is never called by a directory probe. */
class RegisteredAdapter extends LlmAdapter {
  override async *stream() { yield { type: 'finish', reason: { kind: 'stop' } } as const }
}

/** Minimal sandbox provider stub returning a fixed backend identifier. */
class StubSandboxProvider extends SandboxProvider {
  private readonly backend: SandboxBackendName

  constructor(ctx: Context, config: { readonly backend: SandboxBackendName }) {
    super(ctx)
    this.backend = config.backend
  }

  override confine(): Promise<ConfinedArgv> {
    return Promise.reject(new Error('not used in diagnostics test'))
  }

  override activeBackend(signal?: AbortSignal): Promise<SandboxBackendName> {
    signal?.throwIfAborted()
    return Promise.resolve(this.backend)
  }
}

it('collects local facts without probing and excludes environment values', async (test) => {
  const ctx = new Context()
  test.onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('launchEnvironment', createLaunchEnvironmentSnapshot([{ source: 'process', values: {
    HTTPS_PROXY: 'https://secret-user:secret-password@private-proxy.invalid', NODE_EXTRA_CA_CERTS: '/secret/ca.pem',
  } }]))
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(Diagnostics)
  const report = await ctx.intranetDiagnostics.report(false, new AbortController().signal)
  expect(report.environment).toMatchObject({ platform: process.platform, architecture: process.arch, nodeVersion: process.versions.node })
  expect(report.network).toMatchObject({ httpsProxyConfigured: true, extraCaConfigured: true })
  expect(report.gateway.diagnosis).toBe('not-tested')
  expect(JSON.stringify(report)).not.toMatch(/secret|private-proxy/)
  expect((await ctx.intranetDiagnostics.report(true, new AbortController().signal)).gateway.diagnosis).toBe('not-configured')
})

it('probes only the configured namespace and reports model count without model names', async (test) => {
  const ctx = new Context()
  test.onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  ctx.llm.registerAdapter(['intranet-gateway'], new RegisteredAdapter())
  let probes = 0
  ctx.llm.registerModelDiscovery('dsh-llm-intranet-sync', async (request) => {
    probes += 1
    expect(request).toEqual({ provider: 'intranet-gateway' })
    return [{ id: 'private-model-name' }]
  })
  await ctx.plugin(Diagnostics)
  await ctx.intranetDiagnostics.report(false, new AbortController().signal)
  expect(probes).toBe(0)
  const report = await ctx.intranetDiagnostics.report(true, new AbortController().signal)
  expect(probes).toBe(1)
  expect(report.gateway).toEqual({ diagnosis: 'available', modelCount: 1, httpStatus: null })
  expect(JSON.stringify(report)).not.toContain('private-model-name')
})

it.each([
  [new LlmError('secret upstream response', 'DISCOVERY_FAILED', { status: 401 }), 'authentication'],
  [LlmError.fromFailure({ message: 'private endpoint', code: 'INTRANET_DISCOVERY_TIMEOUT' }), 'timeout'],
  [LlmError.fromFailure({ message: 'private endpoint', code: 'INTRANET_DISCOVERY_EMPTY' }), 'empty-catalog'],
  [new LlmError('private endpoint', 'DISCOVERY_FAILED', { cause: Object.assign(new Error('secret hostname'), { code: 'ENOTFOUND' }) }), 'dns'],
  [LlmError.fromFailure({ message: 'private endpoint', code: 'INTRANET_DNS_RESOLUTION_FAILED' }), 'dns'],
  [new LlmError('private endpoint', 'DISCOVERY_FAILED', { cause: Object.assign(new Error('secret hostname'), { code: 'EAI_AGAIN' }) }), 'dns'],
  [new LlmError('private endpoint', 'DISCOVERY_FAILED', { cause: Object.assign(new Error('secret hostname'), { code: 'EAI_NONAME' }) }), 'dns'],
  [new LlmError('private endpoint', 'DISCOVERY_FAILED', { cause: Object.assign(new Error('secret hostname'), { code: 'ERR_NAME_NOT_RESOLVED' }) }), 'dns'],
  [new LlmError('private endpoint', 'DISCOVERY_FAILED', { cause: Object.assign(new Error('secret hostname'), { code: 'ECONNREFUSED' }) }), 'connection'],
  [new LlmError('private endpoint', 'DISCOVERY_FAILED', { cause: Object.assign(new Error('secret hostname'), { code: 'CERT_HAS_EXPIRED' }) }), 'certificate'],
] as const)('classifies a probe failure as %s without its raw text', async (error, expected) => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  ctx.llm.registerAdapter(['intranet-gateway'], new RegisteredAdapter())
  ctx.llm.registerModelDiscovery('dsh-llm-intranet-sync', () => Promise.reject(error))
  await ctx.plugin(Diagnostics)
  const report = await ctx.intranetDiagnostics.report(true, new AbortController().signal)
  expect(report.gateway.diagnosis).toBe(expected)
  expect(JSON.stringify(report)).not.toMatch(/secret|private endpoint/)
})

it('classifies an unknown non-transport cause as unavailable', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  ctx.llm.registerAdapter(['intranet-gateway'], new RegisteredAdapter())
  ctx.llm.registerModelDiscovery('dsh-llm-intranet-sync', () => Promise.reject(new LlmError(
    'private endpoint',
    'DISCOVERY_FAILED',
    { cause: new Error('no transport code') },
  )))
  await ctx.plugin(Diagnostics)
  const report = await ctx.intranetDiagnostics.report(true, new AbortController().signal)
  expect(report.gateway).toEqual({ diagnosis: 'unavailable', modelCount: null, httpStatus: null })
})

it('cancels and awaits an active probe when the service unloads', async (test) => {
  const ctx = new Context()
  test.onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  ctx.llm.registerAdapter(['intranet-gateway'], new RegisteredAdapter())
  const started = Promise.withResolvers<undefined>()
  ctx.llm.registerModelDiscovery('dsh-llm-intranet-sync', (_request, signal) => new Promise((_resolve, reject) => {
    if (signal === undefined) throw new Error('missing signal')
    signal.addEventListener('abort', () => { reject(new LlmError('cancelled', 'ABORTED')) }, { once: true })
    started.resolve(undefined)
  }))
  const fiber = await ctx.plugin(Diagnostics)
  const report = ctx.intranetDiagnostics.report(true, new AbortController().signal)
  await started.promise
  await fiber.dispose()
  expect((await report).gateway.diagnosis).toBe('cancelled')
  expect(ctx.get('intranetDiagnostics')).toBeUndefined()
})

it('reports not-configured when no sandbox provider is mounted', async (test) => {
  const ctx = new Context()
  test.onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(Diagnostics)
  const local = await ctx.intranetDiagnostics.report(false, new AbortController().signal)
  expect(local.sandbox).toEqual({ backend: 'not-configured' })
  const probed = await ctx.intranetDiagnostics.report(true, new AbortController().signal)
  expect(probed.sandbox).toEqual({ backend: 'not-configured' })
})

it.each([
  'bwrap', 'landlock', 'seatbelt', 'windows-acl', 'custom', 'unavailable',
] as const)('reports active sandbox backend %s without exposing paths or arguments (T51/T52)', async (backend) => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(StubSandboxProvider, { backend })
  await ctx.plugin(Diagnostics)
  const report = await ctx.intranetDiagnostics.report(false, new AbortController().signal)
  expect(report.sandbox).toEqual({ backend })
  expect(JSON.stringify(report)).not.toMatch(/\/usr\/bin|RUNNER_|--bind/)
})

it('redacts tokens, client keys and gateway URLs when gateway probe fails alongside sandbox backend (T53)', async (test) => {
  const ctx = new Context()
  test.onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('launchEnvironment', createLaunchEnvironmentSnapshot([{ source: 'process', values: {
    HTTPS_PROXY: 'https://proxy-user:tok-proxy-secret@proxy.intra.test:8443',
    NODE_EXTRA_CA_CERTS: '/etc/enterprise/secret-ca.pem',
  } }]))
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(StubSandboxProvider, { backend: 'bwrap' })
  ctx.llm.registerAdapter(['intranet-gateway'], new RegisteredAdapter())
  ctx.llm.registerModelDiscovery('dsh-llm-intranet-sync', () => Promise.reject(new LlmError(
    'request failed for https://gw-secret.intra.test/v1/models with Bearer tok-user-secret and key k-client-secret',
    'DISCOVERY_FAILED',
    { cause: Object.assign(new Error('connect ECONNREFUSED gw-secret.intra.test:443'), { code: 'ECONNREFUSED' }) },
  )))
  await ctx.plugin(Diagnostics)
  const report = await ctx.intranetDiagnostics.report(true, new AbortController().signal)
  expect(report.gateway).toEqual({ diagnosis: 'connection', modelCount: null, httpStatus: null })
  expect(report.sandbox).toEqual({ backend: 'bwrap' })
  const serialized = JSON.stringify(report)
  expect(serialized).not.toContain('tok-user-secret')
  expect(serialized).not.toContain('tok-proxy-secret')
  expect(serialized).not.toContain('k-client-secret')
  expect(serialized).not.toContain('gw-secret.intra.test')
  expect(serialized).not.toContain('proxy.intra.test')
  expect(serialized).not.toContain('/etc/enterprise/secret-ca.pem')
})

it('returns consistent sandbox reports across repeated invocations (T54)', async (test) => {
  const ctx = new Context()
  test.onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(StubSandboxProvider, { backend: 'landlock' })
  await ctx.plugin(Diagnostics)
  const first = await ctx.intranetDiagnostics.report(false, new AbortController().signal)
  const second = await ctx.intranetDiagnostics.report(false, new AbortController().signal)
  expect(first.sandbox).toEqual({ backend: 'landlock' })
  expect(second.sandbox).toEqual(first.sandbox)
})

it('aborts and awaits an active sandbox backend check when unloading', async (test) => {
  const ctx = new Context()
  test.onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  const started = Promise.withResolvers<undefined>()
  class HangingSandboxProvider extends SandboxProvider {
    override confine(): Promise<ConfinedArgv> {
      return Promise.reject(new Error('not used in diagnostics test'))
    }

    override activeBackend(signal?: AbortSignal): Promise<SandboxBackendName> {
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          reject(new Error('aborted'))
        }, { once: true })
        started.resolve(undefined)
      })
    }
  }
  await ctx.plugin(HangingSandboxProvider)
  const fiber = await ctx.plugin(Diagnostics)
  const pending = ctx.intranetDiagnostics.report(false, new AbortController().signal)
  await started.promise
  await fiber.dispose()
  await expect(pending).rejects.toThrow('aborted')
})
