/** Shipped profile templates, retired bundles, and the offline catalog that does not depend on installed provider packages or registry requests. */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  EXPERIMENTAL_BUNDLES,
  EXTENSION_BUNDLES,
  HIDDEN_BUNDLES,
  MORE_BUNDLES,
  OFFICIAL_ON_DEMAND_CATALOG,
  ON_DEMAND_BUNDLES,
  OPTIONAL_BUNDLES,
  PROFILE_TEMPLATES,
  RETIRED_BUNDLES,
} from '../src/index.ts'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))

describe('Official on-demand catalog', () => {
  it('offers native subagents and default-hidden Computer Use with offline metadata', () => {
    expect(ON_DEMAND_BUNDLES).toEqual(['@deepseek-ai/dsh-subagent-claude-code', '@deepseek-ai/dsh-subagent-codex', '@deepseek-ai/dsh-cua-bundle'])
    expect(OFFICIAL_ON_DEMAND_CATALOG.find(entry => entry.packageName === '@deepseek-ai/dsh-cua-bundle'))
      .toMatchObject({ platforms: ['darwin'], listedByDefault: false })
    expect(OFFICIAL_ON_DEMAND_CATALOG.map(entry => entry.packageName)).toEqual(ON_DEMAND_BUNDLES)
    for (const entry of OFFICIAL_ON_DEMAND_CATALOG) {
      expect(entry.meta.icon).toMatch(/^data:image\/svg\+xml;base64,/)
      for (const text of [entry.meta.title, entry.meta.description]) {
        if (typeof text === 'string') throw new Error('Official metadata requires both shipped languages')
        expect(text.en).toMatch(/\S/)
        expect(text.zh).toMatch(/\S/)
      }
      expect(entry).not.toHaveProperty('version')
    }
  })
})

describe('Shipped profile templates', () => {
  it('stacks the existing mode bundles on base except for the standalone minimal SDK', () => {
    const existingProfiles = Object.fromEntries(Object.entries(PROFILE_TEMPLATES).filter(([name]) => name !== 'enterprise-server'))
    expect(existingProfiles).toEqual({
      acp: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app'] },
      web: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] },
      headless: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'] },
      sdk: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app'] },
      'sdk-minimal': { bundles: ['@deepseek-ai/dsh-sdk-minimal'] },
    })
  })

  it('registers the enterprise server as a standalone shipped profile', () => {
    expect(PROFILE_TEMPLATES['enterprise-server']).toEqual({ bundles: ['@deepseek-ai/dsh-enterprise-server-bundle'] })
  })

  it('keeps the enterprise server bundle out of plugin manager listings', () => {
    expect(HIDDEN_BUNDLES.has('@deepseek-ai/dsh-enterprise-server-bundle')).toBe(true)
  })

  it('retires personalized recommendations and experimental auto-review from optional and plugin-manager lists', () => {
    const retired = [
      '@deepseek-ai/dsh-personalized-recommendations',
      '@deepseek-ai/dsh-experimental-auto-review',
    ] as const
    for (const name of retired) {
      expect(RETIRED_BUNDLES.has(name)).toBe(true)
      expect(OPTIONAL_BUNDLES).not.toContain(name)
      expect(EXTENSION_BUNDLES).not.toContain(name)
      expect(MORE_BUNDLES).not.toContain(name)
      expect(EXPERIMENTAL_BUNDLES.has(name)).toBe(false)
    }
    expect(RETIRED_BUNDLES.has('@deepseek-ai/dsh-experimental-schedule-bundle')).toBe(true)

    const cliManifest = JSON.parse(readFileSync(resolve(REPO_ROOT, 'apps/cli/package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
    }
    for (const name of retired) {
      expect(cliManifest.dependencies).not.toHaveProperty(name)
    }
  })

  it('keeps telemetry, official account/search plugins, and public search disabled in shipped web and headless bundles', () => {
    const bundleDirs: Record<string, string> = {
      '@deepseek-ai/dsh-base': 'packages/bundle/base',
      '@deepseek-ai/dsh-web-app': 'packages/bundle/web-app',
      '@deepseek-ai/dsh-headless': 'packages/bundle/headless',
    }
    const removedPackages = [
      '@deepseek-ai/dsh-deepseek-account-platform',
      '@deepseek-ai/dsh-llm-deepseek-api-key',
      '@deepseek-ai/dsh-llm-deepseek-account',
      '@deepseek-ai/dsh-otel',
      '@deepseek-ai/dsh-session-telemetry-otel',
      '@deepseek-ai/dsh-session-log-deepseek',
      '@deepseek-ai/dsh-host-product-telemetry-otel',
      '@deepseek-ai/dsh-client-product-analytics',
      '@deepseek-ai/dsh-message-feedback',
      '@deepseek-ai/dsh-client-ui-message-feedback',
      '@deepseek-ai/dsh-command-feedback',
      '@deepseek-ai/dsh-web-search-deepseek',
      '@deepseek-ai/dsh-web-deepseek-api',
      '@deepseek-ai/dsh-client-ui-settings-session-log',
      '@deepseek-ai/dsh-client-ui-settings-web-search',
    ]
    for (const profileName of ['web', 'headless'] as const) {
      for (const bundleName of PROFILE_TEMPLATES[profileName]!.bundles) {
        const dir = bundleDirs[bundleName]
        expect(dir).toBeDefined()
        const manifest = JSON.parse(readFileSync(resolve(REPO_ROOT, dir!, 'package.json'), 'utf8')) as {
          dependencies?: Record<string, string>
          dsh?: { bundle?: { patch?: string | string[] } }
        }
        for (const removedPackage of removedPackages) {
          expect(manifest.dependencies, `${profileName} (${bundleName}) still depends on ${removedPackage}`).not.toHaveProperty(removedPackage)
        }
        const patchSpec = manifest.dsh?.bundle?.patch
        const patchFiles = typeof patchSpec === 'string' ? [patchSpec] : patchSpec ?? []
        for (const relPath of patchFiles) {
          const patchContent = readFileSync(resolve(REPO_ROOT, dir!, relPath), 'utf8')
          for (const removedPackage of removedPackages) {
            expect(patchContent, `${relPath} still references ${removedPackage}`).not.toContain(removedPackage)
          }
          if (patchContent.includes("name: '@deepseek-ai/dsh-tool-web'")) {
            expect(patchContent, `${relPath} must set tool-web search: false`).toMatch(/id:\s*tool-web[\s\S]*?search:\s*false/)
          }
        }
      }
    }
  })
})
