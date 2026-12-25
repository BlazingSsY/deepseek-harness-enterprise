import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { EnterpriseConfig } from '@deepseek-ai/dsh-app-boot'
import type { CredentialInfo } from '@deepseek-ai/dsh-credentials/types'
import { remoteErrorOf, remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import CredentialsController from '../src/credentials.ts'
import { MemoryCredentials } from '../../../credentials/credentials/tests/memory.ts'

/** A store whose `describe` carries more than the view declares, as a foreign provider might. */
class LeakyCredentials extends MemoryCredentials {
  override describe(): Promise<CredentialInfo> {
    return Promise.resolve(
      { configured: true, source: 'memory', writable: true, masked: '•'.repeat(9), value: 'sk-leaked', preview: 'sk…ed' } as CredentialInfo,
    )
  }
}

/** A store whose write rejects with a bare string, the way some client libraries do. */
class LiteralRejectingCredentials extends MemoryCredentials {
  override async set(): Promise<void> {
    throw 'the store refused'
  }
}

/** A store whose provider-owned policy rejects an otherwise valid write. */
class RejectingCredentials extends MemoryCredentials {
  override set(): Promise<void> {
    return Promise.reject(new Error('the stored document no longer parses'))
  }
}

async function boot(
  seed: Record<string, string> = {},
  provider: typeof MemoryCredentials = MemoryCredentials,
): Promise<CredentialsController> {
  const ctx = new Context()
  await ctx.plugin(provider, seed)
  await ctx.plugin(CredentialsController)
  return ctx.credentialsController
}

describe('the credentials Remote namespace a configuration surface calls', () => {
  it('publishes the credentials namespace from its own service key', async () => {
    const controller = await boot()
    const binding = controller.typertRemote
    expect(binding.serviceKey).toBe('credentialsController')
    expect(binding.namespace).toBe('credentials')
    expect(remoteMethods(controller)).toEqual([
      { method: 'describe', invocation: { kind: 'direct' } },
      { method: 'set', invocation: { kind: 'direct' } },
      { method: 'unset', invocation: { kind: 'direct' } },
    ])
  })

  it('reports the actionable configuration error while no credential provider is mounted', async () => {
    const ctx = new Context()
    await ctx.plugin(CredentialsController)
    for (const call of [
      () => ctx.credentialsController.describe(['DEEPSEEK_API_KEY']),
      () => ctx.credentialsController.set('DEEPSEEK_API_KEY', 'sk-live'),
      () => ctx.credentialsController.unset('DEEPSEEK_API_KEY'),
    ]) {
      const failure = await call().catch((error: unknown) => error)
      expect(remoteErrorOf(failure)).toMatchObject({
        code: 'gateway/internal',
        message: 'credentials service is absent: this deployment does not mount a credential provider (e.g. @deepseek-ai/dsh-credentials-local) in its composition',
        details: {},
      })
    }
  })

  it('describes a batch of references as one map, values excluded', async () => {
    const controller = await boot({ DEEPSEEK_API_KEY: 'sk-seeded' })
    const described = await controller.describe(['DEEPSEEK_API_KEY', 'OPENAI_API_KEY'])
    expect(described).toEqual({
      DEEPSEEK_API_KEY: { configured: true, source: 'memory', writable: true },
      OPENAI_API_KEY: { configured: false, writable: true },
    })
    expect(JSON.stringify(described)).not.toContain('sk-seeded')
  })

  it('reports an invalid reference as bad-request', async () => {
    const controller = await boot()
    for (const call of [
      () => controller.describe(['DEEPSEEK_API_KEY', 'not a var']),
      () => controller.set('not a var', 'sk-live'),
      () => controller.unset('not a var'),
    ]) {
      const failure = await call().catch((error: unknown) => error)
      expect(remoteErrorOf(failure)).toMatchObject({ code: 'gateway/bad-request' })
    }
  })

  it('answers the largest batch it accepts and reports one reference more as bad-request', async () => {
    const controller = await boot()
    const accepted = Array.from({ length: 64 }, (_unused, index) => `REF_${String(index)}`)
    expect(Object.keys(await controller.describe(accepted))).toHaveLength(64)
    const failure = await controller.describe([...accepted, 'REF_64']).catch((error: unknown) => error)
    expect(remoteErrorOf(failure)).toMatchObject({ code: 'gateway/bad-request' })
  })

  it('answers only the fields the view declares, whatever a provider returns', async () => {
    const controller = await boot({}, LeakyCredentials)
    const described = await controller.describe(['DEEPSEEK_API_KEY'])
    expect(described.DEEPSEEK_API_KEY).toEqual({ configured: true, source: 'memory', writable: true, masked: '•'.repeat(9) })
    expect(JSON.stringify(described)).not.toContain('sk-leaked')
    expect(JSON.stringify(described)).not.toContain('sk…ed')
  })

  it('stores and removes through the same references the batch describes', async () => {
    const controller = await boot()
    await controller.set('DEEPSEEK_API_KEY', 'sk-live')
    expect(await controller.describe(['DEEPSEEK_API_KEY']))
      .toEqual({ DEEPSEEK_API_KEY: { configured: true, source: 'memory', writable: true } })
    await controller.unset('DEEPSEEK_API_KEY')
    expect(await controller.describe(['DEEPSEEK_API_KEY']))
      .toEqual({ DEEPSEEK_API_KEY: { configured: false, writable: true } })
  })

  it('reports a refused write as credential/rejected naming only the reference', async () => {
    const controller = await boot({}, RejectingCredentials)
    const failure = await controller.set('DEEPSEEK_API_KEY', 'sk-live').catch((error: unknown) => error)
    const { code, message, details } = remoteErrorOf(failure) ?? {}
    expect(code).toBe('credential/rejected')
    expect(message).toContain('no longer parses')
    expect(details).toEqual({ ref: 'DEEPSEEK_API_KEY' })
  })

  it('reports an empty value as bad-request', async () => {
    const controller = await boot()
    const failure = await controller.set('DEEPSEEK_API_KEY', '').catch((error: unknown) => error)
    expect(remoteErrorOf(failure)).toMatchObject({ code: 'gateway/bad-request' })
  })

  it('stringifies a refusal that is not an Error', async () => {
    const controller = await boot({}, LiteralRejectingCredentials)
    const failure = await controller.set('DEEPSEEK_API_KEY', 'sk-live').catch((error: unknown) => error)
    expect(remoteErrorOf(failure)?.message).toBe('the store refused')
  })
})

const TEST_ENTERPRISE_CONFIG: EnterpriseConfig = {
  authBase: 'https://sso.intra.test/auth',
  gatewayBase: 'https://gw.intra.test/v1',
  clientKey: 'k-test-client',
  models: [],
}

describe('enterprise mode credential write protection (model-access-T30)', () => {
  async function bootEnterprise(seed: Record<string, string> = {}) {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    ctx.provide('enterpriseConfig', TEST_ENTERPRISE_CONFIG)
    await ctx.plugin(MemoryCredentials, seed)
    await ctx.plugin(CredentialsController)
    return { ctx, controller: ctx.credentialsController }
  }

  it('allows custom model credentials while rejecting the reserved intranet reference without logging secrets', async () => {
    const { ctx, controller } = await bootEnterprise({ EXISTING_KEY: 'sk-existing' })
    const warnSpy = vi.spyOn(ctx.logger, 'warn')
    const customSecret = 'sk-custom-provider-secret'

    await controller.set('CUSTOM_MODEL_API_KEY', customSecret)
    const described = await controller.describe(['EXISTING_KEY', 'CUSTOM_MODEL_API_KEY', 'INTRANET_API_KEY'])
    expect(described).toEqual({
      EXISTING_KEY: { configured: true, source: 'memory', writable: true },
      CUSTOM_MODEL_API_KEY: { configured: true, source: 'memory', writable: true },
      INTRANET_API_KEY: { configured: false, writable: true },
    })
    expect(JSON.stringify(described)).not.toContain(customSecret)
    await controller.unset('CUSTOM_MODEL_API_KEY')
    expect((await controller.describe(['CUSTOM_MODEL_API_KEY'])).CUSTOM_MODEL_API_KEY?.configured).toBe(false)

    const setFailure = await controller.set('INTRANET_API_KEY', 'sk-rogue-secret-value').catch((error: unknown) => error)
    expect(remoteErrorOf(setFailure)).toMatchObject({
      code: 'credential/rejected',
      message: 'Credential reference is reserved by the enterprise deployment',
      details: { ref: 'INTRANET_API_KEY' },
    })
    const unsetFailure = await controller.unset('INTRANET_API_KEY').catch((error: unknown) => error)
    expect(remoteErrorOf(unsetFailure)).toMatchObject({
      code: 'credential/rejected',
      details: { ref: 'INTRANET_API_KEY' },
    })
    expect(warnSpy).toHaveBeenCalledTimes(2)
    for (const args of warnSpy.mock.calls) {
      const logged = args.map(String).join(' ')
      expect(logged).toContain('model.config.write_rejected')
      expect(logged).not.toContain('sk-rogue-secret-value')
      expect(logged).not.toContain('sk-existing')
    }
  })

  it('still rejects invalid credential references and empty values as bad-request in enterprise mode', async () => {
    const { controller } = await bootEnterprise()
    for (const call of [
      () => controller.set('not a var', 'sk-live'),
      () => controller.set('DEEPSEEK_API_KEY', ''),
      () => controller.unset('not a var'),
    ]) {
      const failure = await call().catch((error: unknown) => error)
      expect(remoteErrorOf(failure)?.code).toBe('gateway/bad-request')
    }
  })
})
