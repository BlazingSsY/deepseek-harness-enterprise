/** File failures between validation and commit must not persist partial edits. */
import * as fs from 'node:fs/promises'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { parse } from 'yaml'
import z from '@deepseek-ai/schemastery'
import { PolicyLockedError, readSystemPolicy } from '@deepseek-ai/dsh-app-boot'
import { configurationFixture } from './configuration-fixture.ts'

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>()
  return { ...original, readFile: vi.fn(original.readFile) }
})
afterEach(() => { vi.mocked(fs.readFile).mockReset() })

it.each([
  ['denied read', Object.assign(new Error('denied read'), { code: 'EACCES' })],
  ['truncated YAML', '- id: ['],
  ['wrong document', '{}'],
] as const)('refuses %s observed after initial validation', async (_name, result) => {
  const { ctx, profile } = await configurationFixture({ hmr: false })
  const entry = ctx.configEditor.entries().find(row => row.options.id === 'first')!
  const before = readFileSync(profile.patchPath, 'utf8')
  const read = vi.mocked(fs.readFile)
  if (typeof result === 'string') read.mockResolvedValueOnce(result)
  else read.mockRejectedValueOnce(result)
  await expect(ctx.configEditor.edit(entry, raw => ({ ...raw, count: 6 }))).rejects.toThrow()
  expect(readFileSync(profile.patchPath, 'utf8')).toBe(before)
})

it('creates a patch removed between validation and reading the document', async () => {
  const { ctx, profile } = await configurationFixture({ hmr: false })
  const entry = ctx.configEditor.entries().find(row => row.options.id === 'first')!
  vi.mocked(fs.readFile).mockRejectedValueOnce(Object.assign(new Error('removed'), { code: 'ENOENT' }))
  await ctx.configEditor.edit(entry, raw => ({ ...raw, count: 6 }))
  expect(readFileSync(profile.patchPath, 'utf8')).toContain('count: 6')
})

it('T45 serializes concurrent edits so unlocked theme update succeeds while locked-field mutation rejects', async () => {
  const actualFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(fs.readFile).mockImplementation(actualFs.readFile)

  const policyDir = mkdtempSync(join(tmpdir(), 'settings-concurrent-policy-'))
  onTestFinished(() => { rmSync(policyDir, { recursive: true, force: true }) })
  const overridePath = join(policyDir, 'policy.yml')
  writeFileSync(overridePath, [
    '- id: permission',
    '  config:',
    '    defaultPreset: workspace-write',
    '',
  ].join('\n'))
  const policy = readSystemPolicy({ overridePath })

  const PermissionPlugin = {
    Config: z.object({
      defaultPreset: z.string().default('workspace-write').volatile(),
      theme: z.string().default('light').volatile(),
    }),
    apply: () => {},
  }

  const { ctx, profile } = await configurationFixture({
    hmr: false,
    systemPolicy: policy,
    extraEntries: [
      { id: 'permission', name: 'cordis:permission', config: { defaultPreset: 'workspace-write', theme: 'light' } },
      { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt', config: { includeHarnessIdentity: true } },
    ],
    extraBuiltins: {
      permission: PermissionPlugin,
    },
    extraPackages: {
      '@deepseek-ai/dsh-system-prompt': {
        main: 'export function apply() {}\n',
      },
    },
  })

  const [writeThemeFirst, writeLockedSecond] = await Promise.allSettled([
    ctx.settings.update('permission', { theme: 'dark' }),
    ctx.settings.update('permission', { defaultPreset: 'read-only' }),
  ])
  expect(writeThemeFirst.status).toBe('fulfilled')
  expect(writeLockedSecond.status).toBe('rejected')
  if (writeLockedSecond.status === 'rejected') {
    expect(writeLockedSecond.reason).toBeInstanceOf(PolicyLockedError)
    expect(writeLockedSecond.reason).toMatchObject({
      code: 'policy-locked',
      target: 'permission',
      paths: ['defaultPreset'],
    })
  }
  const savedAfterFirst = parse(readFileSync(profile.patchPath, 'utf8')) as Array<{ id: string; config: Record<string, unknown> }>
  expect(savedAfterFirst.find(row => row.id === 'permission')?.config).toEqual({
    defaultPreset: 'workspace-write',
    theme: 'dark',
  })

  // Reverse arrival order (locked write submitted first alongside unlocked theme change).
  const [writeLockedFirst, writeThemeSecond] = await Promise.allSettled([
    ctx.settings.update('permission', { defaultPreset: 'read-only' }),
    ctx.settings.update('permission', { theme: 'system' }),
  ])
  expect(writeLockedFirst.status).toBe('rejected')
  if (writeLockedFirst.status === 'rejected') {
    expect(writeLockedFirst.reason).toBeInstanceOf(PolicyLockedError)
  }
  expect(writeThemeSecond.status).toBe('fulfilled')
  const savedAfterSecond = parse(readFileSync(profile.patchPath, 'utf8')) as Array<{ id: string; config: Record<string, unknown> }>
  expect(savedAfterSecond.find(row => row.id === 'permission')?.config).toEqual({
    defaultPreset: 'workspace-write',
    theme: 'system',
  })
})
