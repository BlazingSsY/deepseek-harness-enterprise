/**
 * The bundle's substance is its patch file: the `dsh.bundle.patch` manifest
 * field must name a real, parseable patch list.
 */

import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import * as yaml from 'js-yaml'
import { entryListSchema } from '@deepseek-ai/cordis-plugin-include'
import { evaluate } from '@deepseek-ai/cordis-plugin-loader'

describe('dsh-base bundle', () => {
  it('declares a parseable patch list through the dsh.bundle.patch manifest field', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const manifest = JSON.parse(
      readFileSync(resolve(root, 'package.json'), 'utf8'),
    ) as {
      dependencies?: Record<string, string>
      dsh?: { bundle?: { patch?: string } }
    }
    expect(manifest.dsh?.bundle?.patch).toBe('./cordis.patch.yml')
    const parsed = yaml.load(
      readFileSync(resolve(root, manifest.dsh!.bundle!.patch!), 'utf8'),
      { schema: entryListSchema },
    )
    expect(Array.isArray(parsed)).toBe(true)
    // The base layer is one insert list over the empty profile root.
    const rows = (parsed as { insert?: { id?: string; config?: Record<string, unknown>; disabled?: boolean }[] }[]).flatMap(
      patch => patch.insert ?? [],
    )
    expect(rows.length).toBeGreaterThan(45)
    expect(rows.some(row => row.id === 'agent-loop')).toBe(true)
    for (const removedId of [
      'session-log-deepseek',
      'deepseek-account',
      'llm-deepseek',
      'llm-deepseek-account',
      'otel',
      'session-telemetry-otel',
      'command-feedback',
      'web-search-deepseek',
      'web-deepseek-api',
    ]) {
      expect(rows.filter(row => row.id === removedId), `${removedId} should be removed from base`).toHaveLength(0)
    }
    expect(rows.find(row => row.id === 'hmr')).toMatchObject({
      config: { root: [] },
    })
    expect(rows.filter(row => row.id === 'subagent-codex')).toHaveLength(0)
    expect(rows.filter(row => row.id === 'subagent-claude-code')).toHaveLength(0)
    expect(rows.find(row => row.id === 'web')?.config).toEqual({ fetchProvider: 'http' })
    expect(rows.find(row => row.id === 'web-fetch-http')).toBeDefined()
    expect(rows.find(row => row.id === 'tool-web')?.config).toEqual({ fetch: true, search: false, searchTimeoutMs: 60000 })
    expect(manifest.dependencies).not.toHaveProperty('@deepseek-ai/dsh-subagent-codex')
    expect(manifest.dependencies).not.toHaveProperty('@deepseek-ai/dsh-subagent-claude-code')
    for (const removedPackage of [
      '@deepseek-ai/dsh-command-feedback',
      '@deepseek-ai/dsh-deepseek-account-platform',
      '@deepseek-ai/dsh-llm-deepseek-api-key',
      '@deepseek-ai/dsh-llm-deepseek-account',
      '@deepseek-ai/dsh-otel',
      '@deepseek-ai/dsh-session-log-deepseek',
      '@deepseek-ai/dsh-session-telemetry-otel',
      '@deepseek-ai/dsh-web-deepseek-api',
      '@deepseek-ai/dsh-web-search-deepseek',
    ]) {
      expect(manifest.dependencies).not.toHaveProperty(removedPackage)
    }
    expect(manifest.dependencies).toHaveProperty('@deepseek-ai/dsh-web-fetch-http')
    const defaultModelRow = rows.find(row => row.id === 'agent-default-model')
    expect(defaultModelRow).toBeDefined()
    expect(defaultModelRow?.config).toBeUndefined()
    for (const modelLiteral of ['deepseek-flash', 'deepseek-r1', 'deepseek-v3']) {
      expect(JSON.stringify(rows)).not.toContain(modelLiteral)
    }
    expect(JSON.stringify(defaultModelRow)).not.toContain('deepseek-official')
  })

  it('gates each shell stack by platform with a symmetric disabled expression', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const parsed = yaml.load(
      readFileSync(resolve(root, 'cordis.patch.yml'), 'utf8'),
      { schema: entryListSchema },
    )
    if (!Array.isArray(parsed)) throw new TypeError('base patch must parse to a patch list')
    const rows = parsed.flatMap((patch): Record<string, unknown>[] =>
      typeof patch === 'object' && patch !== null
        ? (patch as { insert?: Record<string, unknown>[] }).insert ?? []
        : [],
    )
    // Symmetric gating: each stack's executor and tool rows carry the same
    // platform fact, inverted between the bash and pwsh twins, so exactly one
    // shell stack mounts per host. Evaluate with a platform-scoped context
    // (the `with` scope shadows the global `process`) so both outcomes pin on
    // every host.
    for (const [id, win32, linux] of [
      ['bash-sandbox', true, false],
      ['tool-bash', true, false],
      ['pwsh-sandbox', false, true],
      ['tool-pwsh', false, true],
    ] as const) {
      const row = rows.find(candidate => candidate.id === id)
      if (row === undefined) throw new Error(`base patch must mount ${id}`)
      const expression = (row.disabled as { __jsExpr?: string } | undefined)?.__jsExpr
      if (expression === undefined) throw new Error(`${id} must gate on a !!js disabled expression`)
      expect(Boolean(evaluate({ process: { platform: 'win32' } }, expression)), `${id} on win32`).toBe(win32)
      expect(Boolean(evaluate({ process: { platform: 'linux' } }, expression)), `${id} on linux`).toBe(linux)
    }
    // The platform layer folded into these rows: no separate patch file ships.
    expect(existsSync(resolve(root, 'windows.cordis.patch.yml'))).toBe(false)
  })

  it('exposes all three permission presets and shell tools without forced per-command approval', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    type PatchEntry = {
      id?: string
      config?: Record<string, unknown>
      insert?: PatchEntry[]
    }
    const loadPatch = (filePath: string): PatchEntry[] => {
      const parsed = yaml.load(readFileSync(filePath, 'utf8'), { schema: entryListSchema })
      if (!Array.isArray(parsed)) throw new TypeError(`${filePath} must parse to a patch list`)
      return parsed as PatchEntry[]
    }
    const flattenRows = (entries: PatchEntry[]): PatchEntry[] =>
      entries.flatMap(entry => entry.insert ?? [entry])

    const baseRows = flattenRows(loadPatch(resolve(root, 'cordis.patch.yml')))
    const permissionRow = baseRows.find(row => row.id === 'permission')
    const presets = permissionRow?.config?.['presets'] as Record<string, unknown> | undefined
    expect(Object.keys(presets ?? {})).toEqual(['read-only', 'workspace-write', 'danger-full-access'])
    expect(presets?.['danger-full-access']).toEqual({ sandbox: 'danger-full-access', approval: 'never' })

    const baseApproval = baseRows.find(row => row.id === 'approval')
    expect(baseApproval?.config).toEqual({ policy: 'ask', allowRuntimeNever: true })
    expect(baseRows.find(row => row.id === 'tool-bash')?.config?.['requireApprovalPerCommand']).not.toBe(true)
    expect(baseRows.find(row => row.id === 'tool-pwsh')?.config?.['requireApprovalPerCommand']).not.toBe(true)

    const baseSandbox = baseRows.find(row => row.id === 'sandbox-policy')
    expect(baseSandbox?.config?.['allowedModes']).toEqual(['read-only', 'workspace-write', 'danger-full-access'])

    const headlessRows = flattenRows(loadPatch(resolve(root, '../headless/cordis.patch.yml')))
    const headlessSandbox = headlessRows.find(row => row.id === 'sandbox-policy')
    expect(headlessSandbox?.config?.['allowedModes']).toEqual(['read-only', 'workspace-write', 'danger-full-access'])
    expect(headlessRows.find(row => row.id === 'approval')?.config).toEqual({ policy: 'ask', allowRuntimeNever: true })

    for (const row of [baseSandbox, headlessSandbox]) {
      const modeExpr = (row?.config?.['mode'] as { __jsExpr?: string } | undefined)?.__jsExpr
      expect(modeExpr).toBeDefined()
      expect(evaluate({ process: { env: {} } }, modeExpr!)).toBe('workspace-write')
      expect(evaluate({ process: { env: { DSH_PERMISSION_MODE: 'danger-full-access' } } }, modeExpr!)).toBe('danger-full-access')
      expect(evaluate({ process: { env: { DSH_PERMISSION_MODE: 'unexpected-mode' } } }, modeExpr!)).toBe('workspace-write')
      expect(evaluate({ process: { env: { DSH_PERMISSION_MODE: 'read-only' } } }, modeExpr!)).toBe('read-only')
      expect(evaluate({ process: { env: { DSH_PERMISSION_MODE: 'workspace-write' } } }, modeExpr!)).toBe('workspace-write')
    }

    const webAppRows = flattenRows(loadPatch(resolve(root, '../web-app/cordis.patch.yml')))
    expect(webAppRows.find(row => row.id === 'permission')).toBeUndefined()

    for (const presetName of ['standard', 'ptc', 'cordis'] as const) {
      const presetRows = flattenRows(loadPatch(resolve(root, `../web-app/presets/${presetName}.patch.yml`)))
      const presetRow = presetRows.find(row => row.id === `preset-${presetName}`)
      const plugins = (presetRow?.config?.['plugins'] as PatchEntry[] | undefined) ?? []
      expect(plugins.find(plugin => plugin.id === 'tool-bash')?.config).toBeUndefined()
      expect(plugins.find(plugin => plugin.id === 'tool-pwsh')?.config).toBeUndefined()
    }

    const minimalRows = flattenRows(loadPatch(resolve(root, '../web-app/presets/minimal.patch.yml')))
    const minimalPreset = minimalRows.find(row => row.id === 'preset-minimal')
    const minimalPlugins = ((minimalPreset?.config?.['plugins'] as PatchEntry[] | undefined) ?? []).flatMap(
      plugin => Array.isArray(plugin.config) ? [plugin, ...(plugin.config as PatchEntry[])] : [plugin],
    )
    expect(minimalPlugins.find(plugin => plugin.id === 'persistent-bash')?.config?.['requireApprovalPerCommand']).not.toBe(true)
    expect(minimalPlugins.find(plugin => plugin.id === 'persistent-pwsh')?.config?.['requireApprovalPerCommand']).not.toBe(true)
  })
})
