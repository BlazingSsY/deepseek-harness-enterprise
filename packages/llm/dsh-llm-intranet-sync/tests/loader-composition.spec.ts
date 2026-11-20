/** The real Loader discovers models on activation and withdraws them on unload. */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import { Context, FiberState } from '@deepseek-ai/cordis'
import Loader, { type ModuleLoaderV2 } from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import LlmRuntime, { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import * as IntranetSync from '../src/index.ts'
import { toolReply } from './gateway.ts'

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  try {
    await context?.fiber.dispose()
  } finally {
    context = undefined
    if (root !== undefined) await rm(root, { recursive: true, force: true })
    root = undefined
    vi.restoreAllMocks()
  }
})

it.each(['success', 'empty', 'unavailable', 'no-llm'] as const)('loads the plugin when discovery is %s', async (response) => {
  root = await mkdtemp(join(tmpdir(), 'dsh-intranet-composition-'))
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    ...(response === 'no-llm' ? [] : ['- id: llm', "  name: '@deepseek-ai/dsh-llm'"]),
    ...(response === 'no-llm' ? ['[]'] : []),
    '',
  ].join('\n'))
  const realFetch = globalThis.fetch
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if ((input instanceof Request ? input.url : input.toString()) === 'http://192.168.1.100:8000/v1/chat/completions') {
      return new Response(toolReply.map(frame => `data: ${frame}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
    }
    if ((input instanceof Request ? input.url : input.toString()) !== 'http://192.168.1.100:8000/v1/models') return realFetch(input, init)
    if (response === 'unavailable') throw new Error('fixture gateway unavailable')
    return new Response(JSON.stringify({ data: response === 'empty' ? [] : [{ id: 'deepseek-r1' }, { id: 'deepseek-v3' }] }))
  })

  const ctx = new Context()
  context = ctx
  ctx.baseUrl = pathToFileURL(configPath).href
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-llm', LlmRuntime],
    ['@deepseek-ai/dsh-llm-intranet-sync', IntranetSync],
  ])
  const internal: ModuleLoaderV2 = {
    version: 'v2',
    loadCache: new Map(),
    import: (specifier: string) => {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return Promise.resolve(modules.get(specifier))
    },
    register(): never { throw new Error('unexpected module hook registration') },
    getOrCreateModuleJob(): never { throw new Error('unexpected module job creation') },
    resolveSync(): never { throw new Error('unexpected synchronous module resolution') },
    load(): never { throw new Error('unexpected module load') },
  }
  ctx.loader.internal = internal
  await ctx.loader.create({
    name: 'cordis:include',
    config: {
      path: pathToFileURL(configPath).href,
      patches: [{ insert: [{
        id: 'dsh-llm-intranet-sync',
        name: '@deepseek-ai/dsh-llm-intranet-sync',
        config: { baseUrl: 'http://192.168.1.100:8000/v1', apiKey: 'example-key' },
      }] }],
    },
  })
  await ctx.loader.await()
  const entry = [...ctx.loader.entries()].find(entry => entry.options.id === 'dsh-llm-intranet-sync')
  if (entry === undefined) throw new Error('intranet entry was not inserted')
  if (response === 'no-llm') {
    expect(entry.fiber?.state).toBe(FiberState.PENDING)
    expect(fetchSpy).not.toHaveBeenCalled()
    await ctx.plugin(LlmRuntime)
    await ctx.loader.await()
  }
  expect(entry.fiber?.state).toBe(FiberState.ACTIVE)

  expect(fetchSpy).toHaveBeenCalledWith('http://192.168.1.100:8000/v1/models', expect.objectContaining({ method: 'GET' }))
  expect(new Headers(fetchSpy.mock.calls[0]?.[1]?.headers).get('authorization')).toBe('Bearer example-key')
  const models = await ctx.llm.listModels('intranet-gateway')
  expect(models.map(model => model.id)).toEqual(['deepseek-r1', 'deepseek-v3'])
  expect(models.map(model => model.name)).toEqual(response === 'success' || response === 'no-llm'
    ? ['内网 deepseek-r1', '内网 deepseek-v3']
    : ['内网 deepseek-r1 (离线兜底)', '内网 deepseek-v3 (离线兜底)'])

  if (response === 'success') {
    const assembled = new BlockAssembler()
    for await (const chunk of ctx.llm.stream({
      provider: 'intranet-gateway', model: 'deepseek-v3',
      messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Read sample.txt' }] })],
      tools: [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
    })) assembled.push(chunk)
    expect(assembled.finish).toEqual({ kind: 'tool-calls' })
    expect(assembled.blocks()).toEqual([expect.objectContaining({ type: 'tool-call', name: 'read_file', arguments: '{"path":"sample.txt"}' })])
  }

  await entry.update({ disabled: true })
  await ctx.loader.await()
  expect(ctx.llm.listProviders()).toEqual([])

  await entry.update({ disabled: false })
  await ctx.loader.await()
  expect(entry.fiber?.state).toBe(FiberState.ACTIVE)
  expect(fetchSpy.mock.calls.filter(([input]) => (input instanceof Request ? input.url : input.toString()).endsWith('/models'))).toHaveLength(2)
  expect((await ctx.llm.listModels('intranet-gateway')).map(model => model.id)).toEqual(['deepseek-r1', 'deepseek-v3'])
})
