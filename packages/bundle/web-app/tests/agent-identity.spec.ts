/** IDN-02: every shipped web-app persona aligns with the 机载Harness办公助手 identity and preserves harness:identity. */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parseEntryYaml } from '@deepseek-ai/cordis-plugin-include'

const root = fileURLToPath(new URL('..', import.meta.url))
const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
  dsh?: { bundle?: { patch?: string[] } }
}

type PluginRow = {
  id?: string
  name?: string
  config?: Record<string, unknown>
}

type PatchRow = {
  id?: string
  name?: string
  config?: Record<string, unknown>
  insert?: PluginRow[]
}

function loadPatch(relative: string): PluginRow[] {
  const patches = parseEntryYaml(readFileSync(resolve(root, relative), 'utf8')) as PatchRow[]
  const rows: PluginRow[] = []
  for (const patch of patches) {
    if (patch.insert !== undefined) rows.push(...patch.insert)
    else if (patch.config !== undefined || patch.id !== undefined) rows.push(patch)
  }
  return rows
}

function personaRow(preset: string): PluginRow {
  const rows = loadPatch(`presets/${preset}.patch.yml`)
  const presetRow = rows.find(row => row.id === `preset-${preset}`)
  const plugins = presetRow?.config?.plugins
  const persona = Array.isArray(plugins)
    ? plugins.find((item): item is PluginRow => typeof item === 'object' && item !== null && (item as PluginRow).id === 'persona')
    : undefined
  expect(persona, `${preset} declares a persona row`).toBeDefined()
  return persona as PluginRow
}

describe('dsh-web-app agent identity', () => {
  it('keeps the enterprise office-assistant personaPrefix on the deployment system-prompt row', () => {
    const rows = loadPatch(manifest.dsh!.bundle!.patch![0]!)
    const systemPrompt = rows.find(row => row.id === 'system-prompt')
    expect(systemPrompt?.config?.personaPrefix).toBe('你是“机载Harness办公助手”，面向企业研发与办公场景的智能助手。你的思考内容（内部推理过程）与最终输出内容都必须使用简体中文。')
    expect(systemPrompt?.config?.personaPrefix).toContain('你的思考内容（内部推理过程）与最终输出内容都必须使用简体中文')
    // The deployment persona never suppresses the locked harness:identity section.
    expect(systemPrompt?.config?.includeHarnessIdentity).toBeUndefined()
  })

  it.each(['standard', 'ptc', 'cordis', 'chat'])('aligns the %s preset persona with the built-in identity', (preset) => {
    const config = personaRow(preset).config
    expect(config?.prefix).toBe('你是“机载Harness办公助手”，面向企业研发与办公场景的智能助手。你的思考内容（内部推理过程）与最终输出内容都必须使用简体中文。')
    expect(config?.prefix).toContain('你的思考内容（内部推理过程）与最终输出内容都必须使用简体中文')
    expect(config?.complete).toBeUndefined()
  })

  it('keeps the minimal preset a pure literal persona that no longer owns the complete prompt', () => {
    const config = personaRow('minimal').config
    // No {{model}} template variable: dsh-llm's variable is not mounted for this preset.
    expect(config?.prefix).toBe('你是“机载Harness办公助手”，专业高效的软件工程与办公智能助手。你的思考内容（内部推理过程）与最终输出内容都必须使用简体中文。')
    expect(config?.prefix).toContain('你的思考内容（内部推理过程）与最终输出内容都必须使用简体中文')
    // complete: true would erase the harness:identity section from every assembled prompt.
    expect(config?.complete).toBeUndefined()
    expect(config?.includeRuntimeContext).toBe(false)
  })

  it('leaves no upstream model-vendor branding in any shipped patch file', () => {
    for (const file of manifest.dsh!.bundle!.patch!) {
      const content = readFileSync(resolve(root, file), 'utf8')
      expect(content, file).not.toContain('powered by the {{model}} model')
      expect(content, file).not.toContain('powered by DeepSeek Harness')
      expect(content, file).not.toContain('该助手为DeepSeek')
      expect(content, file).not.toContain('深度求索')
    }
  })
})
