/**
 * Vocabulary-contract tests for the sandbox seam: the fail-closed error's
 * structured identity is what tool results and consumers key on, so its
 * shape is pinned here, next to the vocabulary that owns it. Provider
 * behavior is each implementation's suite (`dsh-sandbox-local`); consumer
 * behavior is each consumer's (`dsh-bash-sandbox`).
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SANDBOX_UNAVAILABLE, SandboxProvider, SandboxUnavailableError, SandboxUnsupportedPolicyError } from '@deepseek-ai/dsh-sandbox'
import type { ConfinedArgv } from '@deepseek-ai/dsh-sandbox'

describe('SandboxUnsupportedPolicyError', () => {
  it('distinguishes an unsupported policy from an unavailable backend', () => {
    const error = new SandboxUnsupportedPolicyError('The selected backend cannot grant additional directories.')
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('SandboxUnsupportedPolicyError')
    expect(error.code).toBe('SANDBOX_UNSUPPORTED_POLICY')
    expect(error.message).toBe('The selected backend cannot grant additional directories.')
  })
})

describe('SandboxUnavailableError', () => {
  it('carries the structured { name, code } identity consumers key on', () => {
    const error = new SandboxUnavailableError('read-only')
    expect(error.name).toBe('SandboxUnavailableError')
    expect(error.code).toBe(SANDBOX_UNAVAILABLE)
    expect(error).toBeInstanceOf(Error)
  })

  it('names the refused mode and missing local backends without suggesting danger-full-access', () => {
    const error = new SandboxUnavailableError('workspace-write')
    expect(error.message).toContain('"workspace-write"')
    expect(error.message).toContain('refusing to run the command unconfined')
    expect(error.message).toContain('bwrap')
    expect(error.message).toContain('Landlock')
    expect(error.message).not.toContain('danger-full-access')
    expect(error.message).not.toContain('Runner failure')
  })

  it('carries the runner detail when the failure is discovered at execution time', () => {
    // The late twin of the confine-time throw: an unprobed sole candidate
    // that fails closed at exec surfaces the SAME error, with the runner's
    // own first stderr line as the cause.
    const error = new SandboxUnavailableError('read-only', 'landlock-run: landlock is not enforced by this kernel')
    expect(error.code).toBe(SANDBOX_UNAVAILABLE)
    expect(error.message).toContain('Runner failure: landlock-run: landlock is not enforced by this kernel')
  })
})

describe('SandboxProvider#activeBackend', () => {
  class BaseOnlySandboxProvider extends SandboxProvider {
    async confine(): Promise<ConfinedArgv> {
      throw new Error('not implemented')
    }
  }

  it('defaults to unavailable and respects an already-aborted signal', async () => {
    const ctx = new Context()
    await ctx.plugin(BaseOnlySandboxProvider)
    await expect(ctx.sandbox.activeBackend()).resolves.toBe('unavailable')
    await expect(ctx.sandbox.activeBackend(AbortSignal.abort(new Error('aborted')))).rejects.toThrow('aborted')
    await ctx.fiber.dispose()
  })
})
