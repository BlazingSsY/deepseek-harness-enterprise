/** Explicit probes report useful fixed classes without disclosing deployment values. */

import { Context } from '@deepseek-ai/cordis'
import { expect, it, onTestFinished } from 'vitest'
import LlmRuntime, { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import { createLaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import Diagnostics from '../src/index.ts'

/** Register a route whose model transport is never called by a directory probe. */
class RegisteredAdapter extends LlmAdapter {
  override async *stream() { yield { type: 'finish', reason: { kind: 'stop' } } as const }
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
  [new LlmError('private endpoint', 'INTRANET_DISCOVERY_TIMEOUT'), 'timeout'],
  [new LlmError('private endpoint', 'INTRANET_DISCOVERY_EMPTY'), 'empty-catalog'],
  [new LlmError('private endpoint', 'DISCOVERY_FAILED', { cause: Object.assign(new Error('secret hostname'), { code: 'ENOTFOUND' }) }), 'dns'],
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
