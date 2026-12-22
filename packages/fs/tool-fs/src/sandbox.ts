/**
 * The sandbox-escalation API shared by the `write` and `edit` tools: the
 * per-call policy resolution, the advertised escalation fields, and the denial-marker
 * mapping — all delegating the vocabulary and the fail-closed approval
 * sequence to `@deepseek-ai/dsh-sandbox` (the same pieces `@deepseek-ai/dsh-tool-bash`
 * uses), so bash and fs escalate identically. Built ONCE per plugin from
 * `ctx.fs.sandboxMode` (the capability fact — is a confining backend mounted?)
 * and shared by both mutating tools.
 *
 * @module @deepseek-ai/dsh-tool-fs/sandbox
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type { SandboxExecutionPolicy, SandboxMode } from '@deepseek-ai/dsh-sandbox'
import { ESCALATION_TARGETS, WIDER_MODES, approveEscalation, canonicalizePathForFence, escalationHintMarker, hostedWorkspaceRoot, isPathUnder, sandboxDenialMarker, sandboxPermissionsDescription, validateEscalationArgs } from '@deepseek-ai/dsh-sandbox'
import type { SandboxPolicyService } from '@deepseek-ai/dsh-sandbox-policy'
import { FsError, type FsTarget } from '@deepseek-ai/dsh-fs'

/** The two escalation arguments a mutating tool may carry (advertised only under a confining backend). */
export interface FsEscalationArgs {
  sandbox_permissions?: string
  justification?: string
}

/** The schema fields for the escalation arguments, spread into a tool's `parameters` when a confining backend is mounted. */
export interface EscalationSchemaFields {
  sandbox_permissions: { type: 'string'; enum: string[]; description: string }
  justification: { type: 'string'; description: string }
}

/**
 * The filesystem escalation API: advertisement gating, per-call policy
 * resolution, the one-approved wider retry, and denial-marker mapping. A pure
 * product of `ctx` at plugin apply time.
 */
export class FsSandboxController {
  /** The escalation targets this composition advertises (`[]` when no confining backend is mounted). */
  readonly escalationModes: readonly SandboxMode[]
  /** Whether the mounted filesystem confines mutations. */
  private readonly hasSandbox: boolean
  /** Shared per-session policy resolver, required by a confining backend. */
  private readonly policy: SandboxPolicyService | undefined

  constructor(private readonly ctx: Context) {
    const defaultMode = ctx.fs.sandboxMode
    this.hasSandbox = defaultMode !== undefined
    this.policy = defaultMode === undefined ? undefined : ctx.get('sandboxPolicy')
    if (defaultMode !== undefined && this.policy === undefined) {
      throw new Error('tool-fs: the mounted filesystem confines but ctx.sandboxPolicy is missing')
    }
    this.escalationModes = this.allowedTargets()
  }

  /** Compute permitted escalation targets from `sandboxPolicy.allowedModes()` and `ESCALATION_TARGETS`. */
  private allowedTargets(): SandboxMode[] {
    if (this.policy === undefined) return []
    const permitted = this.policy.allowedModes()
    return ESCALATION_TARGETS.filter(mode => permitted.includes(mode))
  }

  /**
   * The escalation schema fields for a mutating tool's `parameters`. Call it
   * only under a confining backend (guard on {@link escalationModes}); the
   * enum pins the composition-permitted target vocabulary, the strict-wider
   * check happens per call at execution.
   * @returns the two escalation parameter specs.
   */
  schemaFields(): EscalationSchemaFields {
    const targets = this.allowedTargets()
    return {
      sandbox_permissions: {
        type: 'string',
        enum: [...targets],
        description: sandboxPermissionsDescription('operation', targets),
      },
      justification: {
        type: 'string',
        description: 'Required with sandbox_permissions: one sentence for the user explaining '
          + 'why this exact file operation needs the wider access. Use the language of the user’s current request.',
      },
    }
  }

  /**
   * The policy to stamp onto this mutation: an approved escalation grant (a
   * strictly wider retry resolved through `ctx.approval` before anything
   * executes), else the Session's standing mode. An omitted or repeated mode
   * permits an omitted or blank justification; repeating the mode needs no
   * approval. A different mode requires a non-empty justification, and a
   * non-empty justification without a mode is rejected. The workspace root is
   * the original Session directory, or the deployment fallback when absent.
   * @param toolName - the mutating tool's name, for the approval audit trail.
   * @param args - the call's escalation arguments.
   * @param exec - the tool-execution context (agent, callId, signal).
   * @param targets - resolved mutation targets when the caller has them; used
   *   to refuse a hosted-workspace escalation before any approval prompt.
   * @returns the policy to pass to the mutation, or undefined for an
   *   unsandboxed backend.
   */
  async resolvePolicy(
    toolName: string,
    args: FsEscalationArgs,
    exec: ToolExecution,
    targets?: readonly FsTarget[],
  ): Promise<SandboxExecutionPolicy | undefined> {
    const standingPolicy = this.policy?.resolve({ ...exec.agent ? { session: exec.agent.session } : {} })
    if (args.sandbox_permissions !== undefined && args.sandbox_permissions === standingPolicy?.mode) return standingPolicy
    const justification = args.sandbox_permissions === undefined && args.justification?.trim() === ''
      ? undefined
      : args.justification
    validateEscalationArgs(args.sandbox_permissions, justification)
    if (args.sandbox_permissions === undefined || args.justification === undefined) {
      return standingPolicy
    }
    if (!this.hasSandbox) {
      throw new Error('sandbox_permissions is not available in this composition (no sandboxing filesystem to escalate)')
    }
    const hostedRoot = hostedWorkspaceRoot()
    if (targets !== undefined && hostedRoot !== undefined) {
      const root = await canonicalizePathForFence(hostedRoot)
      for (const candidate of targets) {
        const physical = await canonicalizePathForFence(candidate.displayPath)
        if (!(await isPathUnder(physical, root))) {
          throw new FsError(
            `cannot escalate sandbox for "${candidate.displayPath}": file access denied outside hosted workspace root`,
            'FS_SANDBOX_DENIED',
          )
        }
      }
    }
    const policy = standingPolicy as SandboxExecutionPolicy
    const approvedMode = await approveEscalation(
      {
        requestedMode: args.sandbox_permissions,
        justification: args.justification,
        effectiveMode: policy.mode,
        subject: 'operation',
        allowedTargets: this.allowedTargets(),
      },
      {
        approver: this.ctx.get('approval'),
        agent: exec.agent,
        callId: exec.callId,
        toolName,
        signal: exec.signal,
        logger: this.ctx.logger,
      },
    )
    return { ...policy, mode: approvedMode }
  }

  /**
   * Map a thrown provider error for the model: a `FS_SANDBOX_DENIED` becomes a
   * `FsError` whose text is the shared `[sandbox: …]` denial marker plus the
   * same-turn escalation hint, so a policy denial reads identically to bash's
   * WHILE keeping the structured `FS_SANDBOX_DENIED` code — `ToolRuntime`
   * populates `result.error` only for `HarnessError` instances, so a plain
   * `Error` would strip the code retry/observers key off. Any other error
   * passes through unchanged. A `FS_SANDBOX_DENIED` only arises under a
   * confining backend, which always advertises the escalation fields, so the
   * hint always applies here.
   * @param error - the error thrown by the mutation.
   * @param policy - the policy stamped onto the call (names the mode in the marker).
   * @returns the error to throw — the marker `FsError` for a sandbox denial, else the original.
   */
  mapError(error: FsError, policy: SandboxExecutionPolicy | undefined): FsError
  /**
   * Map a caught value, preserving failures other than sandbox denials.
   * @param error - value thrown by a mutation.
   * @param policy - policy stamped onto the call, when applicable.
   * @returns the denial marker error, or the unchanged caught value.
   */
  mapError(error: unknown, policy: SandboxExecutionPolicy | undefined): unknown
  mapError(error: unknown, policy: SandboxExecutionPolicy | undefined): unknown {
    if (!(error instanceof FsError) || error.code !== 'FS_SANDBOX_DENIED') return error
    // A FS_SANDBOX_DENIED only arises under a confining backend, whose tool
    // path always resolves a policy before mutation.
    const mode = (policy as SandboxExecutionPolicy).mode
    const wider = WIDER_MODES[mode]?.filter(target => this.allowedTargets().includes(target))
    const body = wider !== undefined && wider.length > 0
      ? `${sandboxDenialMarker(mode)}\n${escalationHintMarker('operation', wider)}`
      : sandboxDenialMarker(mode)
    return new FsError(body, 'FS_SANDBOX_DENIED', { cause: error })
  }
}
