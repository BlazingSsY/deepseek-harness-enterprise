import { gzipSync } from 'node:zlib'
import { expect, it, vi } from 'vitest'
import { IMAGE_MANIFEST_PATH, LOWERING_VERSION } from '../src/image-layout.ts'
import { packTar } from '../src/storage/tar.ts'
import type { TunnelOutboundFrame } from '../src/transport/frames.ts'
import { createWorkerHost, type HostContext } from '../src/worker-host.ts'

it('boots the profile through the image app-boot and answers the queued boot request', async () => {
  const root = '/dsh'
  const profile = { name: 'web', dir: '/dsh/home/profiles/web', patchPath: '/dsh/home/profiles/web/cordis.patch.yml', layers: [] }
  const encoder = new TextEncoder()
  const image = gzipSync(packTar({
    [IMAGE_MANIFEST_PATH]: encoder.encode(JSON.stringify({
      root, profile: 'web', installation: 'dsh', lowered: LOWERING_VERSION,
      javascriptEntries: 1, visitedEntries: 1, rewrittenEntries: 1, lazy: [],
    })),
    'home/profiles/web/cordis.patch.yml': encoder.encode('[]\n'),
    'node_modules/@deepseek-ai/dsh-app-boot/package.json': encoder.encode('{"main":"index.js"}'),
    'node_modules/@deepseek-ai/dsh-app-boot/index.js': encoder.encode('module.exports = require("fixture-app-boot")\n'),
  }))
  const services: Record<string, unknown> = {
    connection: { browserPeer: {}, createSharedFetchHandler: () => ({}) },
    typertGateway: { wireStream: { failure: () => ({}) } },
    webServer: { collectIndexInjections: () => [] },
  }
  const ctx: HostContext = {
    logger: { exporter: () => {} },
    get: name => services[name],
    provide: () => {},
    plugin: async () => {},
    fiber: { dispose: async () => {} },
  }
  const frames: TunnelOutboundFrame[] = []
  const host = createWorkerHost({
    root,
    image,
    staticModules: {
      'fixture-app-boot': () => ({
        loadLayeredEnv: () => ({}),
        loadProfile: () => profile,
        reportSkippedBundles: () => {},
        readProfilePatches: () => [],
        PluginPackages: () => {},
        boot: async (_binName: string, _path: string, _patches: unknown[], prepare: (ctx: HostContext) => Promise<void>) => {
          await prepare(ctx)
          return ctx
        },
      }),
      '@deepseek-ai/dsh-launch-environment': () => ({ DSH_LAUNCH_ENVIRONMENT_KEY: 'launchEnvironment' }),
      '@deepseek-ai/dsh-cmdline': () => ({ provideCmdline: () => {} }),
      '@deepseek-ai/cordis': () => ({ Logger: {} }),
    },
    requestListener: () => Promise.reject(new Error('fixture has no HTTP listener')),
    channel: { postMessage: (frame) => { frames.push(frame) } },
  })

  vi.stubGlobal('process', globalThis.process)
  try {
    host.handleMessage({ t: 'req', id: 1, method: 'GET', url: 'https://example.test/__boot__', headers: {} })
    await host.start()
  } finally {
    vi.unstubAllGlobals()
    await host.stop()
  }

  const [frame] = frames
  expect(frame).toMatchObject({ t: 'res', id: 1, status: 200 })
  if (frame?.t !== 'res' || frame.body === undefined) throw new Error('boot response carried no body')
  expect(new TextDecoder().decode(frame.body)).toBe('{"injections":[]}')
})
