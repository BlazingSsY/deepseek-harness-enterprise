/** The ACP app bundle's declared profile patch. */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as yaml from 'js-yaml'
import { describe, expect, it } from 'vitest'
import { entryListSchema } from '@deepseek-ai/cordis-plugin-include'

describe('dsh-acp-app bundle', () => {
  it('declares startup-gated ACP serving without overriding base HMR policy', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
      dsh?: { bundle?: { patch?: string } }
    }
    expect(manifest.dsh?.bundle?.patch).toBe('./cordis.patch.yml')
    expect(manifest.dependencies).toHaveProperty('@deepseek-ai/dsh-acp')
    expect(manifest.dependencies).toHaveProperty('@deepseek-ai/dsh-llm-deepseek-api-key')
    const patches = yaml.load(
      readFileSync(resolve(root, manifest.dsh!.bundle!.patch!), 'utf8'),
      { schema: entryListSchema },
    ) as Array<{
      id?: string
      disabled?: boolean
      insert?: Array<{ config?: { model?: string; provider?: string }; id?: string; inject?: string[]; name?: string }>
    }>
    expect(patches.find(patch => patch.id === 'hmr')).toMatchObject({ disabled: true })
    expect(patches.find(patch => patch.id === 'session-title-llm')).toMatchObject({ disabled: true })
    // IDN-02: the deployment persona is the enterprise office assistant.
    expect(patches.find(patch => patch.id === 'system-prompt')).toMatchObject({
      config: { personaPrefix: '你是“机载Harness办公助手”，面向企业研发与办公场景的智能助手。你的思考内容（内部推理过程）与最终输出内容都必须使用简体中文。' },
    })
    expect(JSON.stringify(patches.find(patch => patch.id === 'system-prompt'))).toContain('你的思考内容（内部推理过程）与最终输出内容都必须使用简体中文')
    const patchContent = readFileSync(resolve(root, manifest.dsh!.bundle!.patch!), 'utf8')
    expect(patchContent).not.toContain('powered by the {{model}} model')
    const rows = patches.flatMap(patch => patch.insert ?? [])
    expect(rows.find(row => row.id === 'acp-app-startup')?.name).toBe('@deepseek-ai/dsh-acp-app')
    expect(rows.find(row => row.id === 'llm-deepseek')?.name).toBe('@deepseek-ai/dsh-llm-deepseek-api-key')
    expect(rows.find(row => row.id === 'acp')).toMatchObject({
      inject: ['acpAppStartup'],
      config: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
    })
  })
})
