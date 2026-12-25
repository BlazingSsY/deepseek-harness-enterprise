/** Cross-module contract: the strict-remote TLS discovery marker must decode exactly in llm-pi-ai discovery. */
import { describe, expect, it, vi } from 'vitest'
import { createModelsOperations } from '../src/client/operations.ts'
import { decodeDiscoveryProvider } from '../../../llm/llm-pi-ai/src/discovery.ts'

describe('TLS discovery provider marker contract', () => {
  it.each([true, false])('round-trips tlsInsecureSkipVerify=%s through the wire provider marker', async (tls) => {
    const discoverModels = vi.fn(async (_settingsNs: string, _request: unknown) => ({
      ok: true as const,
      value: [] as never[],
    }))
    const ctx = { remote: { llm: { discoverModels } } } as never
    const operations = createModelsOperations(ctx)
    const outcome = await operations.discoverModels('llm-pi-ai', {
      provider: 'acme-gateway',
      baseURL: 'https://acme.test/v1',
      tlsInsecureSkipVerify: tls,
    })
    expect(outcome).toEqual({ kind: 'found', models: [] })
    const wire = discoverModels.mock.calls[0]?.[1] as { provider?: string } | undefined
    expect(wire?.provider).toBeDefined()
    expect(decodeDiscoveryProvider(wire?.provider)).toEqual({
      provider: 'acme-gateway',
      tlsInsecureSkipVerify: tls,
    })
  })
})
