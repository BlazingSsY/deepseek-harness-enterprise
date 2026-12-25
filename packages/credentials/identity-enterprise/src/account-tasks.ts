/** Cancel running work when an enterprise account session ends. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from './types.ts'

/**
 * Identify active work in an enterprise workspace.
 * @param agent - live Agent to inspect.
 * @returns whether enterprise sign-out should interrupt its current turn.
 */
export function isRunningEnterpriseTask(agent: Pick<Agent, 'status'>): boolean {
  return agent.status === 'running'
}

/**
 * Cancel running Agents on enterprise sign-out, retaining their queued work.
 * @param ctx - identity provider context that owns the listener.
 */
export function installEnterpriseTaskCancellation(ctx: Context): void {
  ctx.inject(['agents'], (scope) => {
    scope.on('enterprise-identity/signed-out', () => {
      for (const agent of scope.agents.list()) {
        if (isRunningEnterpriseTask(agent)) {
          agent.cancel({ kind: 'hook', reason: 'enterprise-identity/signed-out' }, { keepInbox: true })
        }
      }
    })
  })
}
