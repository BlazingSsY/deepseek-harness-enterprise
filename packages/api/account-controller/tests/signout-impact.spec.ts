/** Enterprise sign-out affects every running workspace turn. */
import { Context } from '@deepseek-ai/cordis'
import { expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AccountController } from '../src/index.ts'

it('reports an active turn before its first model request and excludes idle Agents', async () => {
  const ctx = new Context()
  const active: Pick<Agent, 'status' | 'session'>[] = []
  const task = (status: Agent['status'], provider?: string): Pick<Agent, 'status' | 'session'> => ({
    status, session: { requestContext: () => provider === undefined ? undefined : { provider, model: 'model' } } as Agent['session'],
  })
  ctx.provide('agents', { list: () => active } as Context['agents'])
  const controller = new AccountController(ctx)
  try {
    active.push(task('idle', 'intranet'))
    expect(controller.hasRunningAccountTasks()).toBe(false)
    active.push(task('running'))
    expect(controller.hasRunningAccountTasks()).toBe(true)
    active.pop()
    active.push(task('running', 'unrelated-provider'))
    expect(controller.hasRunningAccountTasks()).toBe(true)
  } finally { await ctx.fiber.dispose() }
})
