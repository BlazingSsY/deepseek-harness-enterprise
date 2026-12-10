/** Verification that web-app removes telemetry/feedback/public-search rows, disables probe defaults, and turns off web_search in presets. */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { describe, expect, it } from 'vitest'

interface AgentPresetRow {
  id?: string
  name?: string
  config?: {
    id?: string
    plugins?: Array<{ id?: string; name?: string; config?: Record<string, unknown> }>
  }
}

describe('dsh-web-app shipped isolation', () => {
  it('removes telemetry, analytics, feedback, and public search rows and disables registry probing', () => {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      dependencies?: Record<string, string>
    }
    for (const removedPackage of [
      '@deepseek-ai/dsh-host-product-telemetry-otel',
      '@deepseek-ai/dsh-client-product-analytics',
      '@deepseek-ai/dsh-message-feedback',
      '@deepseek-ai/dsh-client-ui-message-feedback',
      '@deepseek-ai/dsh-client-ui-settings-session-log',
      '@deepseek-ai/dsh-client-ui-settings-web-search',
    ]) {
      expect(manifest.dependencies).not.toHaveProperty(removedPackage)
    }

    const rows = loadOverlayPatches('web-app', fileURLToPath(new URL('../cordis.patch.yml', import.meta.url)))
      .flatMap(patch => patch.insert ?? [])
    for (const removedId of [
      'desktop-product-telemetry',
      'product-analytics',
      'message-feedback',
      'ui-message-feedback',
      'ui-settings-session-log',
      'ui-settings-web-search',
    ]) {
      expect(rows.filter(row => row.id === removedId), `${removedId} should be removed`).toHaveLength(0)
    }
    expect(rows.find(row => row.id === 'ui-plugin-manager')?.config).toMatchObject({
      registryProbeEnabled: false,
    })
  })

  it.each(['standard', 'ptc', 'cordis'] as const)('sets tool-web.search to false in the %s preset', (preset) => {
    const rows = loadOverlayPatches(`web-preset-${preset}`, fileURLToPath(new URL(`../presets/${preset}.patch.yml`, import.meta.url)))
      .flatMap(patch => patch.insert ?? []) as AgentPresetRow[]
    const presetEntry = rows.find(row => row.config?.id === preset)
    const toolWeb = presetEntry?.config?.plugins?.find(plugin => plugin.id === 'tool-web')
    expect(toolWeb?.name).toBe('@deepseek-ai/dsh-tool-web')
    expect(toolWeb?.config).toMatchObject({ fetch: true, search: false })
  })
})
