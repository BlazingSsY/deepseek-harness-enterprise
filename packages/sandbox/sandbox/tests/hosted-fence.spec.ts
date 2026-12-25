/** Component-wise hosted fence canonicalization regression tests. */
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { canonicalizePathForFence, isPathUnder } from '../src/index.ts'

const linkDirectory = (target: string, path: string): Promise<void> =>
  process.platform === 'win32' ? symlink(target, path, 'junction') : symlink(target, path, 'dir')

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function fixture() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'dsh-sandbox-hosted-fence-')))
  roots.push(base)
  const workspaceRoot = join(base, 'workspace')
  await mkdir(workspaceRoot)
  return { base, workspaceRoot }
}

describe('canonicalizePathForFence', () => {
  it('follows a symlink before folding .. so an outside target stays outside', async () => {
    const { base, workspaceRoot } = await fixture()
    const outsideTarget = join(base, 'outside-target')
    await mkdir(outsideTarget)
    await linkDirectory(outsideTarget, join(workspaceRoot, 'link-out'))
    const candidate = `${workspaceRoot}${sep}link-out${sep}..${sep}escaped`
    const canonical = await canonicalizePathForFence(candidate)
    expect(canonical).toBe(join(base, 'escaped'))
    expect(await isPathUnder(canonical, await canonicalizePathForFence(workspaceRoot))).toBe(false)
  })

  it('follows a dangling symlink before folding .. so its outside target is not aliased inside', async () => {
    const { base, workspaceRoot } = await fixture()
    const danglingTarget = join(base, 'missing-target')
    await linkDirectory(danglingTarget, join(workspaceRoot, 'link-dangling'))
    const candidate = `${workspaceRoot}${sep}link-dangling${sep}..${sep}escaped`
    const canonical = await canonicalizePathForFence(candidate)
    expect(canonical).toBe(join(base, 'escaped'))
    expect(await isPathUnder(canonical, await canonicalizePathForFence(workspaceRoot))).toBe(false)
  })

  it('accepts an inside symlink followed by .. and returns the canonical inside spelling', async () => {
    const { workspaceRoot } = await fixture()
    await mkdir(join(workspaceRoot, 'real'))
    await linkDirectory(join(workspaceRoot, 'real'), join(workspaceRoot, 'link-in'))
    const candidate = `${workspaceRoot}${sep}link-in${sep}..${sep}inside${sep}project`
    const canonical = await canonicalizePathForFence(candidate)
    expect(canonical).toBe(join(workspaceRoot, 'inside', 'project'))
    expect(await isPathUnder(canonical, await canonicalizePathForFence(workspaceRoot))).toBe(true)
  })

  it('handles virtual tails, relative inputs, and lexical root fast paths', async () => {
    const { workspaceRoot } = await fixture()
    const canonicalRoot = await canonicalizePathForFence(workspaceRoot)
    expect(await canonicalizePathForFence(join(workspaceRoot, 'missing', 'child'))).toBe(join(canonicalRoot, 'missing', 'child'))
    expect(await isPathUnder(join(canonicalRoot, 'already', 'inside'), canonicalRoot)).toBe(true)
    expect(await isPathUnder(join(dirname(canonicalRoot), 'other'), canonicalRoot)).toBe(false)
    const relative = await canonicalizePathForFence('.')
    expect(await canonicalizePathForFence(relative)).toBe(relative)
  })
})
