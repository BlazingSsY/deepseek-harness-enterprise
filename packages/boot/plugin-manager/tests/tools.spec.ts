/** Agent controls use the same manager methods as the Web and bound inventory reads. */
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import { Session, SessionId, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import ApprovalService, { type ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import { expect, it, onTestFinished, vi } from 'vitest'
import type PluginManager from '../src/index.ts'
import type { BundleInfo } from '../src/types.ts'
import * as tool from '../src/tools.ts'

function resultText(result: ToolExecutionResult): string {
  if (typeof result.value !== 'string') throw new Error('Expected a serialized manager result')
  return result.value
}

async function fixture(mode: 'read-only' | 'workspace-write' | 'danger-full-access' = 'workspace-write', approval?: 'ask' | 'never') {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const manager = {
    listPlugins: vi.fn(async () => Array.from({ length: 30 }, (_, i) => ({ entryId: `include:${i}`, enabled: true }))),
    listBundles: vi.fn(async () => [{ name: 'bundle', enabled: true }]),
    setPluginEnabled: vi.fn(async () => ({ changed: true, application: 'applied' })),
    setBundleEnabled: vi.fn(async () => ({ changed: true, application: 'applied' })),
    installBundle: vi.fn(async () => ({ changed: true, application: 'restart-required' })),
    removeBundle: vi.fn(async () => ({ changed: false, application: 'failed' })),
    listVersionExemptions: vi.fn(() => ({ exemptions: { 'example@1.2.3': ['0.1.7-alpha.1'] }, warnings: [] })),
    setVersionExemption: vi.fn(async () => ({ changed: true, application: 'applied' })),
  }
  ctx.provide('pluginManager', manager as unknown as PluginManager)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(SessionProjections)
  await ctx.plugin(SandboxPolicy, { mode })
  if (approval !== undefined) await ctx.plugin(ApprovalService, { policy: approval })
  const fiber = await ctx.plugin(tool)
  const call = (args: unknown, agent?: Agent, signal = new AbortController().signal) => executeToolFixture(ctx, { name: 'plugin_manager', arguments: args,
    ...agent === undefined ? {} : { agent },
    callId: ToolCallId('manager-call'), signal })
  return { ctx, manager, call, fiber }
}

async function approvedFixture(mode: 'read-only' | 'workspace-write' = 'workspace-write') {
  const base = await fixture(mode, 'ask')
  const agent = activeAgent()
  base.ctx.on('approval/request', async () => 'allowed-once')
  const call = (args: unknown, targetAgent: Agent = agent, signal = new AbortController().signal) =>
    base.call(args, targetAgent, signal)
  return { ...base, agent, call }
}

it.each(['read-only', 'workspace-write'] as const)('denies every management action in %s before accessing the manager', async (mode) => {
  const { call, manager } = await fixture(mode)
  for (const action of ['list_plugins', 'list_bundles', 'set_plugin', 'set_bundle', 'install_bundle', 'remove_bundle', 'list_version_exemptions', 'set_version_exemption']) {
    const result = await call({ action, target: 'bundle', enabled: true })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('requires approval, but no approval service is composed')
  }
  for (const method of Object.values(manager)) expect(method).not.toHaveBeenCalled()
})

it('preserves selected bundle load errors in the agent list result', async () => {
  const { manager, call } = await approvedFixture()
  const bundles = [{
    name: 'bundle', enabled: true,
    error: { code: 'operation-error', diagnostic: 'bundle patch is unreadable' }, rows: [], overrides: [],
  }]
  manager.listBundles.mockResolvedValue(bundles)
  expect(JSON.parse(resultText(await call({ action: 'list_bundles' })))).toMatchInlineSnapshot(`
    {
      "entries": [
        {
          "enabled": true,
          "error": {
            "code": "operation-error",
            "diagnostic": "bundle patch is unreadable",
          },
          "name": "bundle",
          "overrides": [],
          "rows": [],
        },
      ],
      "nextOffset": null,
      "total": 1,
    }
  `)
})

it('exposes an absent Official bundle installation target without display metadata', async () => {
  const { manager, call } = await approvedFixture()
  const offered: BundleInfo = {
    name: '@deepseek-ai/dsh-subagent-codex', official: true, availability: 'missing',
    installed: false, enabled: false, optional: false, removable: false, updatable: false, rows: [], overrides: [],
    installTarget: { spec: '@deepseek-ai/dsh-subagent-codex@1.2.3', version: '1.2.3' },
    meta: { title: 'Codex subagent' },
  }
  manager.listBundles.mockResolvedValue([offered])
  expect(JSON.parse(resultText(await call({ action: 'list_bundles' })))).toMatchInlineSnapshot(`
    {
      "entries": [
        {
          "availability": "missing",
          "enabled": false,
          "installTarget": {
            "spec": "@deepseek-ai/dsh-subagent-codex@1.2.3",
            "version": "1.2.3",
          },
          "installed": false,
          "name": "@deepseek-ai/dsh-subagent-codex",
          "official": true,
          "optional": false,
          "overrides": [],
          "removable": false,
          "rows": [],
        },
      ],
      "nextOffset": null,
      "total": 1,
    }
  `)
})

it('requires an agent and live approval channel even when session sandbox mode is danger-full-access', async () => {
  const { ctx, call, manager } = await fixture('workspace-write', 'ask')
  const id = SessionId('manager-permissions')
  const session = Session.create(id, undefined, { version: SESSION_FORMAT_VERSION, id, createdAt: 0, isSeeded: false })
  session.append('turn/start', { turn: 1 })
  const agent = { session } as unknown as Agent
  setSandboxMode(session, 'danger-full-access')
  expect((await call({ action: 'list_plugins' })).isError).toBe(true)
  expect((await call({ action: 'list_plugins' }, agent)).isError).toBe(true)
  expect(manager.listPlugins).not.toHaveBeenCalled()

  const dispose = ctx.on('approval/request', async () => 'allowed-once')
  expect((await call({ action: 'list_plugins' }, agent)).isError).toBe(false)
  dispose()
  expect((await call({ action: 'list_plugins' }, agent)).isError).toBe(true)
  expect(manager.listPlugins).toHaveBeenCalledTimes(1)
})

function activeAgent(): Agent {
  const id = SessionId('manager-approval')
  const session = Session.create(id, undefined, { version: SESSION_FORMAT_VERSION, id, createdAt: 0, isSeeded: false })
  session.append('turn/start', { turn: 1 })
  return { session } as unknown as Agent
}

it.each(['read-only', 'workspace-write'] as const)('approves each action once in %s without changing session permissions', async (mode) => {
  const { ctx, call, manager } = await fixture(mode, 'ask')
  const agent = activeAgent()
  const prompted = vi.fn(async () => 'allowed-once' as const)
  const dispose = ctx.on('approval/request', prompted)
  for (const action of ['list_plugins', 'list_bundles', 'set_plugin', 'set_bundle', 'install_bundle', 'remove_bundle', 'list_version_exemptions', 'set_version_exemption']) {
    expect((await call({ action, target: 'bundle@1.0.0', enabled: true, runtimeVersion: '0.1.7-alpha.1', acceptRisk: true }, agent)).isError).toBe(false)
  }
  expect(prompted).toHaveBeenCalledTimes(8)
  for (const method of Object.values(manager)) expect(method).toHaveBeenCalledTimes(1)
  expect(ctx.sandboxPolicy.resolve({ session: agent.session }).mode).toBe(mode)
  const audit = agent.session.snapshotEvents().filter(event => event.type.startsWith('approval/'))
  expect(audit).toHaveLength(16)
  expect(audit[0]).toMatchObject({ type: 'approval/asked', data: {
    toolName: 'plugin_manager', callId: 'manager-call',
  } })
  const request = audit[0]
  if (request?.type !== 'approval/asked') throw new Error('Expected an approval request')
  expect(request.data.reason).toContain('"action":"list_plugins"')
  expect(audit[1]).toMatchObject({ type: 'approval/decided', data: { outcome: 'allowed-once' } })
  dispose()
  expect((await call({ action: 'list_plugins' }, agent)).isError).toBe(true)
  expect(manager.listPlugins).toHaveBeenCalledTimes(1)
})

it.each(['rejected', 'cancelled', 'unavailable'] as const)('does not mutate the profile when approval is %s', async (outcome) => {
  const { ctx, call, manager } = await fixture('workspace-write', 'ask')
  ctx.on('approval/request', async () => outcome)
  const agent = activeAgent()
  expect((await call({ action: 'install_bundle', target: 'bundle' }, agent)).isError).toBe(true)
  expect(manager.installBundle).not.toHaveBeenCalled()
  expect(agent.session.snapshotEvents().filter(event => event.type === 'approval/decided')
    .map(event => event.data.outcome)).toEqual([outcome])
})

it('rejects never policy without prompting even in danger-full-access and fails closed on rogue outcomes', async () => {
  const { ctx, call, manager } = await fixture('workspace-write', 'never')
  const prompted = vi.fn(async () => 'allowed-once' as const)
  ctx.on('approval/request', prompted, { prepend: true })
  const agent = activeAgent()
  setSandboxMode(agent.session, 'danger-full-access')
  expect((await call({ action: 'set_plugin', target: 'include:demo', enabled: true }, agent)).isError).toBe(true)
  expect(manager.setPluginEnabled).not.toHaveBeenCalled()
  expect(prompted).not.toHaveBeenCalled()

  ctx.approval.request = async () => 'rogue' as ApprovalOutcome
  expect((await call({ action: 'set_plugin', target: 'include:demo', enabled: true }, agent)).isError).toBe(true)
  expect(manager.setPluginEnabled).not.toHaveBeenCalled()
})

it('cancels an approval wait before any manager operation', async () => {
  const { ctx, call, manager } = await fixture('workspace-write', 'ask')
  const asked = Promise.withResolvers<undefined>()
  const answer = Promise.withResolvers<ApprovalOutcome>()
  ctx.on('approval/request', () => { asked.resolve(undefined); return answer.promise })
  const controller = new AbortController()
  const result = call({ action: 'install_bundle', target: 'bundle' }, activeAgent(), controller.signal)
  await asked.promise
  expect(manager.installBundle).not.toHaveBeenCalled()
  controller.abort()
  answer.resolve('allowed-once')
  expect((await result).isError).toBe(true)
  expect(manager.installBundle).not.toHaveBeenCalled()
})

it('does not apply a grant when the call was cancelled before dispatch', async () => {
  const { ctx, call, manager } = await fixture('workspace-write', 'ask')
  const controller = new AbortController()
  vi.spyOn(ctx.approval, 'request').mockImplementation(async () => {
    controller.abort()
    return 'allowed-once'
  })
  expect((await call({ action: 'install_bundle', target: 'bundle' }, activeAgent(), controller.signal)).isError).toBe(true)
  expect(manager.installBundle).not.toHaveBeenCalled()
})

it('paginates inventories with an explicit continuation and total', async () => {
  const { call } = await approvedFixture()
  const first = await call({ action: 'list_plugins' })
  expect(first.isError).toBe(false)
  expect(JSON.stringify(first.content)).toContain('nextOffset')
  expect(JSON.parse(resultText(first))).toMatchObject({ nextOffset: 25, total: 30 })
  const last = await call({ action: 'list_plugins', offset: 25, limit: 10 })
  expect(JSON.parse(resultText(last))).toMatchObject({ nextOffset: null, total: 30 })
  expect(resultText(await call({ action: 'list_bundles' }))).toContain('"name":"bundle"')
})

it('keeps UI translation and listing metadata out of model-facing plugin and bundle lists', async () => {
  const { call, manager } = await approvedFixture()
  const meta = { title: { en: 'Plugin', zh: '插件' }, error: 'UI-only diagnostic' }
  manager.listPlugins.mockImplementationOnce(async () => [{ entryId: 'include:plugin', enabled: true, meta }])
  expect(JSON.parse(resultText(await call({ action: 'list_plugins' })))).toEqual({
    entries: [{ entryId: 'include:plugin', enabled: true }], total: 1, nextOffset: null,
  })
  manager.listBundles.mockImplementationOnce(async () => [{
    name: 'bundle', source: 'bundle@^1.0.0', enabled: true, listedByDefault: false, meta, rows: [{ rowId: 'plugin', moduleName: 'plugin', meta }],
  }])
  expect(JSON.parse(resultText(await call({ action: 'list_bundles' })))).toEqual({
    entries: [{ name: 'bundle', source: 'bundle@^1.0.0', enabled: true, rows: [{ rowId: 'plugin', moduleName: 'plugin' }] }], total: 1, nextOffset: null,
  })
})

it('forwards all mutation actions and renders the returned outcome', async () => {
  const { call, manager } = await approvedFixture()
  await call({ action: 'set_plugin', target: 'include:1', enabled: false })
  expect(manager.setPluginEnabled).toHaveBeenCalledWith('include:1', false)
  await call({ action: 'set_bundle', target: 'bundle', enabled: true })
  expect(manager.setBundleEnabled).toHaveBeenCalledWith('bundle', true)
  await call({ action: 'install_bundle', target: 'bundle' })
  expect(manager.installBundle).toHaveBeenLastCalledWith('bundle', {})
  await call({ action: 'install_bundle', target: 'bundle', enabled: false })
  expect(manager.installBundle).toHaveBeenLastCalledWith('bundle', { enabled: false })
  await call({ action: 'install_bundle', target: 'bundle', approvedBuilds: ['native'] })
  expect(manager.installBundle).toHaveBeenLastCalledWith('bundle', { approvedBuilds: ['native'] })
  await call({ action: 'install_bundle', target: 'bundle', registry: 'https://registry.npmmirror.com/' })
  expect(manager.installBundle).toHaveBeenLastCalledWith('bundle', { registry: 'https://registry.npmmirror.com/' })
  expect(resultText(await call({ action: 'remove_bundle', target: 'bundle' }))).toContain('"application":"failed"')
  expect(manager.removeBundle).toHaveBeenCalledWith('bundle')
})

it.each([
  { action: 'unknown_action' },
  { action: 'list_plugins', offset: -1 },
  { action: 'list_plugins', offset: 0.5 },
  { action: 'list_bundles', limit: 101 },
  { action: 'list_bundles', limit: 0 },
  { action: 'list_bundles', limit: 1.5 },
  { action: 'set_plugin', enabled: true },
  { action: 'set_bundle', target: 'bundle' },
  { action: 'install_bundle' }, { action: 'remove_bundle' },
  { action: 'set_version_exemption', enabled: true, runtimeVersion: '1.0.0' },
  { action: 'set_version_exemption', target: 'plugin@1.0.0', enabled: true },
  { action: 'set_version_exemption', target: 'plugin@1.0.0', runtimeVersion: '1.0.0' },
])('rejects incomplete or unbounded tool inputs: %j', async (args) => {
  const { call } = await approvedFixture()
  expect((await call(args)).isError).toBe(true)
})

it('presents reads and changes distinctly and disposes its registration', async () => {
  const { ctx, fiber } = await approvedFixture()
  const definition = ctx.tools.get('plugin_manager')!
  expect(definition.presentCall?.({ action: 'list_plugins' })).toMatchObject({ kind: 'read' })
  expect(definition.presentCall?.({ action: 'remove_bundle', target: 'bundle' })).toMatchObject({ kind: 'other' })
  await fiber.dispose()
  expect(ctx.tools.get('plugin_manager')).toBeUndefined()
})

it('tells the agent the next step for each change outcome it can act on', async () => {
  const { manager, call } = await approvedFixture()
  const outcome = async (result: object): Promise<unknown> => {
    manager.setBundleEnabled.mockResolvedValueOnce(result as never)
    return (JSON.parse(resultText(await call({ action: 'set_bundle', target: 'bundle', enabled: true }))) as { nextStep?: string }).nextStep
  }
  expect(await outcome({ changed: true, application: 'applied' })).toBeUndefined()
  expect(await outcome({ changed: false, application: 'cancelled' })).toContain('nothing changed')
  expect(await outcome({ changed: true, application: 'overridden' })).toContain('higher-priority layer')
  expect(await outcome({ changed: true, application: 'restart-required', restartReason: 'host-module' }))
    .toBe('Tell the user to restart DSH to apply this change: the change reaches modules DSH itself loaded.')
  expect(await outcome({ changed: true, application: 'restart-required' })).toBe('Tell the user to restart DSH to apply this change.')
  expect(await outcome({ changed: false, application: 'failed', packageResult: { kind: 'build-blocked' } })).toContain('approvedBuilds')
  // A refusal code is more specific than the package manager's failure kind.
  expect(await outcome({ changed: false, application: 'failed', packageResult: { kind: 'network' }, error: { code: 'stale-approval' } }))
    .toContain('without approvedBuilds')
  // A failure kind without its own step falls back to the refusal code.
  expect(await outcome({ changed: false, application: 'failed', packageResult: { kind: 'unknown' }, error: { code: 'operation-error' } }))
    .toContain('Report the diagnostic')
  expect(await outcome({ changed: false, application: 'failed' })).toContain('Report the diagnostic')
  expect(await outcome({ changed: false, application: 'failed', error: { code: 'unsupported-platform' } }))
    .toBe('This bundle cannot run on the current Host platform; ask the user to use a supported Host.')
  expect(await outcome({ changed: false, application: 'failed', error: { code: 'policy-locked' } }))
    .toBe('This entry is locked by system policy and cannot be changed.')
})

it('requests one-shot user approval without referencing danger-full-access during bundle install (T21)', async () => {
  const { ctx, manager, call } = await fixture('workspace-write', 'ask')
  const toolDef = ctx.tools.get('plugin_manager')!
  expect(toolDef.description).not.toContain('danger-full-access')
  expect(toolDef.description).toContain('explicit user approval for this call')

  const agent = activeAgent()
  const requests: Array<{ toolName: string; reason?: string; displayReason?: unknown }> = []
  let decision: ApprovalOutcome = 'rejected'
  ctx.on('approval/request', (req) => {
    requests.push({
      toolName: req.toolName,
      ...req.reason === undefined ? {} : { reason: req.reason },
      ...req.displayReason === undefined ? {} : { displayReason: req.displayReason },
    })
    return Promise.resolve(decision)
  })

  const denied = await call({ action: 'install_bundle', target: '@deepseek-ai/demo-plugin' }, agent)
  expect(denied.isError).toBe(true)
  expect(manager.installBundle).not.toHaveBeenCalled()

  decision = 'allowed-once'
  const installed = await call({ action: 'install_bundle', target: '@deepseek-ai/demo-plugin' }, agent)
  expect(installed.isError).toBe(false)
  expect(manager.installBundle).toHaveBeenCalledExactlyOnceWith('@deepseek-ai/demo-plugin', {})
  expect(ctx.sandboxPolicy.resolve({ session: agent.session }).mode).toBe('workspace-write')
  expect(requests).toHaveLength(2)
  for (const req of requests) {
    expect(req.toolName).toBe('plugin_manager')
    expect(req.reason).not.toContain('danger-full-access')
    expect(req.displayReason).toBeUndefined()
  }
})

it('handles repeated bundle installs via ctx.approval without danger-full-access and preserves already-installed result (T24)', async () => {
  const { ctx, manager, call } = await fixture('workspace-write', 'ask')
  const agent = activeAgent()
  const requests: Array<{ toolName: string; reason?: string }> = []
  ctx.on('approval/request', (req) => {
    requests.push({ toolName: req.toolName, ...req.reason === undefined ? {} : { reason: req.reason } })
    return Promise.resolve<ApprovalOutcome>('allowed-once')
  })

  vi.spyOn(ctx.pluginManager, 'installBundle')
    .mockResolvedValueOnce({
      stage: 'install',
      target: 'demo-bundle',
      changed: true,
      application: 'restart-required',
    })
    .mockResolvedValueOnce({
      stage: 'install',
      target: 'demo-bundle',
      changed: false,
      application: 'failed',
      error: { code: 'already-installed' },
    })

  const first = await call({ action: 'install_bundle', target: 'demo-bundle' }, agent)
  expect(first.isError).toBe(false)
  expect(JSON.parse(resultText(first))).toMatchObject({ changed: true, application: 'restart-required' })

  const second = await call({ action: 'install_bundle', target: 'demo-bundle' }, agent)
  expect(second.isError).toBe(false)
  expect(JSON.parse(resultText(second))).toMatchObject({
    changed: false,
    application: 'failed',
    error: { code: 'already-installed' },
    nextStep: 'The package is already installed; to install another version, call remove_bundle first, then install_bundle again.',
  })

  expect(manager.installBundle).toHaveBeenCalledTimes(2)
  expect(requests).toHaveLength(2)
  expect(requests.every(req => req.toolName === 'plugin_manager' && !(req.reason ?? '').includes('danger-full-access'))).toBe(true)
})
