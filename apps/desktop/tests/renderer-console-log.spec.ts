import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  RENDERER_CONSOLE_LOG_LINE_MAX_CHARS,
  RENDERER_CONSOLE_LOG_NAME,
  RendererConsoleLog,
} from '../src/renderer-console-log.ts'

const TIME = new Date('2026-11-23T05:00:00.000Z')
let scratch: string

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'dsh-renderer-console-log-'))
})

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true })
})

describe('RendererConsoleLog', () => {
  it('appends timestamped warning and error lines in arrival order', async () => {
    const logs = join(scratch, 'logs')
    const log = new RendererConsoleLog(logs, () => undefined)
    log.append('warning', 'app.js:10 connection lost, retry #1', TIME)
    log.append('error', 'app.js:20 first\nsecond', TIME)
    await log.flushed()
    expect(await readFile(join(logs, RENDERER_CONSOLE_LOG_NAME), 'utf8')).toBe(
      '2026-11-23T05:00:00.000Z warning app.js:10 connection lost, retry #1\n'
      + '2026-11-23T05:00:00.000Z error app.js:20 first\n  second\n')
  })

  it.skipIf(process.platform === 'win32')('creates the file readable only by its owner', async () => {
    const log = new RendererConsoleLog(scratch, () => undefined)
    log.append('warning', 'a', TIME)
    await log.flushed()
    expect((await stat(join(scratch, RENDERER_CONSOLE_LOG_NAME))).mode & 0o777).toBe(0o600)
  })

  it('truncates an oversized message', async () => {
    const log = new RendererConsoleLog(scratch, () => undefined)
    log.append('error', 'x'.repeat(RENDERER_CONSOLE_LOG_LINE_MAX_CHARS + 5), TIME)
    await log.flushed()
    const text = await readFile(join(scratch, RENDERER_CONSOLE_LOG_NAME), 'utf8')
    expect(text).toBe(`2026-11-23T05:00:00.000Z error ${'x'.repeat(RENDERER_CONSOLE_LOG_LINE_MAX_CHARS)} [truncated]\n`)
  })

  it('rotates the existing file once an append would exceed the cap', async () => {
    const path = join(scratch, RENDERER_CONSOLE_LOG_NAME)
    await writeFile(path, 'old\n')
    const line = `${TIME.toISOString()} warning next\n`
    const log = new RendererConsoleLog(scratch, () => undefined, 4 + line.length - 1)
    log.append('warning', 'next', TIME)
    await log.flushed()
    expect(await readFile(`${path}.1`, 'utf8')).toBe('old\n')
    expect(await readFile(path, 'utf8')).toBe(line)
  })

  it('keeps appending below the cap without rotating', async () => {
    const path = join(scratch, RENDERER_CONSOLE_LOG_NAME)
    const line = `${TIME.toISOString()} warning next\n`
    const log = new RendererConsoleLog(scratch, () => undefined, line.length * 2)
    log.append('warning', 'next', TIME)
    log.append('warning', 'next', TIME)
    await log.flushed()
    expect(await readFile(path, 'utf8')).toBe(line + line)
    await expect(stat(`${path}.1`)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('reports the first write failure once and drops later lines', async () => {
    const blocker = join(scratch, 'not-a-directory')
    await writeFile(blocker, '')
    const onFailure = vi.fn()
    const log = new RendererConsoleLog(join(blocker, 'logs'), onFailure)
    log.append('warning', 'a', TIME)
    log.append('error', 'b', TIME)
    await log.flushed()
    log.append('error', 'c', TIME)
    await log.flushed()
    expect(onFailure).toHaveBeenCalledOnce()
    const [error] = onFailure.mock.calls[0] as [NodeJS.ErrnoException]
    expect(['ENOTDIR', 'EEXIST']).toContain(error.code)
  })
})
