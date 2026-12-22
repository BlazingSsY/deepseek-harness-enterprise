/** IDN-02: the headless deployment persona aligns with the 机载Harness办公助手 identity. */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as yaml from 'js-yaml'
import { describe, expect, it } from 'vitest'
import { entryListSchema } from '@deepseek-ai/cordis-plugin-include'

describe('dsh-headless agent identity', () => {
  it('keeps the enterprise office-assistant personaPrefix and no upstream branding', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
      dsh?: { bundle?: { patch?: string } }
    }
    const content = readFileSync(resolve(root, manifest.dsh!.bundle!.patch!), 'utf8')
    const patches = yaml.load(content, { schema: entryListSchema }) as Array<{
      id?: string
      config?: { personaPrefix?: string; includeHarnessIdentity?: boolean }
    }>
    const systemPrompt = patches.find(patch => patch.id === 'system-prompt')
    expect(systemPrompt?.config?.personaPrefix)
      .toBe('你是“机载Harness办公助手”，面向企业研发与办公场景的智能助手。你的思考内容（内部推理过程）与最终输出内容都必须使用简体中文。')
    expect(systemPrompt?.config?.personaPrefix).toContain('你的思考内容（内部推理过程）与最终输出内容都必须使用简体中文')
    // The locked harness:identity section stays mounted (includeHarnessIdentity unset).
    expect(systemPrompt?.config?.includeHarnessIdentity).toBeUndefined()
    expect(content).not.toContain('powered by the {{model}} model')
    expect(content).not.toContain('powered by DeepSeek Harness')
  })
})
