/**
 * Local JSONL security audit log plugin.
 *
 * Captures credential-redacted identity, model call, shell command, file write,
 * approval, plugin management, and policy change events into `~/.dsh/audit/audit.jsonl`
 * (or a configured path) with fail-isolated writes and hot-reload support.
 *
 * @module @deepseek-ai/dsh-session-audit-jsonl
 */

import { type Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import type {} from '@deepseek-ai/dsh-identity-enterprise'
import type {} from '@deepseek-ai/dsh-identity-enterprise/types'
import type {} from '@deepseek-ai/dsh-authorization'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval/types'
import type {} from '@deepseek-ai/dsh-plugin-manager/types'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-settings/types'
import type {} from '@deepseek-ai/dsh-app-boot'
import {
  extractTextContent,
  extractToolResultAuditEvents,
  parseCredentialReference,
  type AuditEventDetail,
  type AuditEventKind,
  type AuditRecord,
} from './extractors.ts'
import { AuditJsonlWriter } from './writer.ts'

export { redactCommandCredentials } from './redact.ts'
export type {
  ApprovalAuditDetail,
  AuditEventDetail,
  AuditEventKind,
  AuditRecord,
  AuthAuditDetail,
  FileWriteAuditDetail,
  ModelCallAuditDetail,
  PluginChangeAuditDetail,
  PolicyChangeAuditDetail,
  ShellCommandAuditDetail,
} from './extractors.ts'

/** Cordis plugin name used by Loader configuration and diagnostics. */
export const name = 'session-audit-jsonl'

/** Configuration options for the local JSONL audit log plugin. */
export interface Config {
  /**
   * Include user prompt text and assistant response text on `model_call` entries.
   * Defaults to `false` to protect conversation privacy. Changes reload the plugin.
   */
  includeConversationBody: boolean
  /**
   * Destination path for JSONL audit records.
   * Defaults to `dshHomePath('audit', 'audit.jsonl')`.
   */
  filePath?: string
}

/** Validated configuration schema for {@link SessionAuditJsonlService}. */
export const Config = z.object({
  includeConversationBody: z.boolean().default(false),
  filePath: z.string(),
})

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessionAuditJsonl: SessionAuditJsonlService
  }
}

interface ModelRoute {
  readonly provider: string
  readonly model: string
}

interface PendingApproval {
  readonly toolName: string
  readonly callId?: string
}

function resolveAuditFilePath(configuredPath?: string): string {
  if (configuredPath !== undefined && configuredPath.trim().length > 0) {
    return configuredPath
  }
  return dshHomePath('audit', 'audit.jsonl')
}

/**
 * Cordis service subscribing to runtime audit sources and persisting sanitized
 * JSONL records with per-path serialization and failure isolation.
 */
export class SessionAuditJsonlService extends Service {
  /** Schemastery configuration schema shared with Cordis Loader. */
  static readonly Config = Config

  private readonly pluginConfig: Config
  private readonly writer: AuditJsonlWriter
  private readonly sessionRoutes = new Map<string, ModelRoute>()
  private readonly pendingPrompts = new Map<string, string>()
  private readonly turnsWithAssistant = new Map<string, Set<number>>()
  private readonly pendingApprovals = new Map<string, PendingApproval>()
  private disposed = false

  /**
   * Initialize the local JSONL audit writer and register event listeners.
   *
   * @param ctx - plugin context owning event subscriptions and logger access.
   * @param config - validated plugin configuration.
   */
  constructor(ctx: Context, config: Config) {
    super(ctx, 'sessionAuditJsonl')
    this.pluginConfig = config
    const targetPath = resolveAuditFilePath(config.filePath)
    this.writer = new AuditJsonlWriter(targetPath, {
      warn: (message, detail) => { this.ctx.logger.warn(message, detail) },
      info: (message, detail) => { this.ctx.logger.info(message, detail) },
    })
    this.registerSubscriptions()
    this.ctx.effect(() => () => this.shutdown(), 'sessionAuditJsonl.drain')
  }

  /**
   * Resolved JSONL file path targeted by this service instance.
   *
   * @returns absolute audit file path.
   */
  get filePath(): string {
    return this.writer.filePath
  }

  /**
   * Total audit records dropped due to I/O errors during this instance's lifetime.
   *
   * @returns cumulative dropped record count.
   */
  get droppedCount(): number {
    return this.writer.droppedCount
  }

  /**
   * Wait for every queued JSONL write emitted by this instance to finish.
   *
   * @returns promise resolving once all pending writes settle.
   */
  async drain(): Promise<void> {
    await this.writer.drain()
  }

  private async shutdown(): Promise<void> {
    this.disposed = true
    this.sessionRoutes.clear()
    this.pendingPrompts.clear()
    this.turnsWithAssistant.clear()
    this.pendingApprovals.clear()
    await this.writer.drain()
  }

  private currentUsername(): string | null {
    return this.ctx.get('enterpriseIdentity')?.profile?.username ?? null
  }

  private emitRecord(kind: AuditEventKind, detail: AuditEventDetail, usernameOverride?: string | null): void {
    if (this.disposed) return
    const record: AuditRecord = {
      ts: new Date().toISOString(),
      username: usernameOverride === undefined ? this.currentUsername() : usernameOverride,
      kind,
      detail,
    }
    this.writer.enqueue(kind, JSON.stringify(record))
  }

  private resolveSessionRoute(session: Session): ModelRoute | undefined {
    const cached = this.sessionRoutes.get(session.id)
    if (cached !== undefined) return cached

    const header = session.requestHeader()
    if (header !== undefined) {
      const route: ModelRoute = {
        provider: header.config.provider,
        model: header.config.model,
      }
      this.sessionRoutes.set(session.id, route)
      return route
    }
    return undefined
  }

  private clearSessionState(sessionId: string): void {
    this.sessionRoutes.delete(sessionId)
    this.pendingPrompts.delete(sessionId)
    this.turnsWithAssistant.delete(sessionId)
    const approvalPrefix = `${sessionId}:`
    for (const key of this.pendingApprovals.keys()) {
      if (key.startsWith(approvalPrefix)) {
        this.pendingApprovals.delete(key)
      }
    }
  }

  private handleSessionEvent(session: Session, event: SessionEvent): void {
    if (this.disposed) return

    switch (event.type) {
      case 'request/header': {
        this.sessionRoutes.set(session.id, {
          provider: event.data.header.config.provider,
          model: event.data.header.config.model,
        })
        return
      }
      case 'turn/start': {
        this.resolveSessionRoute(session)
        return
      }
      case 'user/message': {
        if (this.pluginConfig.includeConversationBody && event.data.source.kind === 'user') {
          this.pendingPrompts.set(session.id, extractTextContent(event.data.content))
        }
        return
      }
      case 'assistant/message': {
        let turns = this.turnsWithAssistant.get(session.id)
        if (turns === undefined) {
          turns = new Set<number>()
          this.turnsWithAssistant.set(session.id, turns)
        }
        turns.add(event.data.turn)

        const route = this.resolveSessionRoute(session) ?? {
          provider: event.data.message.source.provider,
          model: event.data.message.source.model,
        }
        const includeBody = this.pluginConfig.includeConversationBody
        const prompt = includeBody ? this.pendingPrompts.get(session.id) : undefined
        const response = includeBody ? extractTextContent(event.data.message.content) : undefined

        this.emitRecord('model_call', {
          sessionId: session.id,
          turn: event.data.turn,
          step: event.data.step,
          provider: route.provider,
          model: route.model,
          ...(event.data.usage !== undefined ? { usage: event.data.usage } : {}),
          ...(event.data.interrupted === true ? { interrupted: true } : {}),
          ...(prompt !== undefined ? { prompt } : {}),
          ...(response !== undefined ? { response } : {}),
        })
        return
      }
      case 'turn/end': {
        const prompt = this.pluginConfig.includeConversationBody ? this.pendingPrompts.get(session.id) : undefined
        this.pendingPrompts.delete(session.id)

        const turns = this.turnsWithAssistant.get(session.id)
        const hadAssistant = turns?.delete(event.data.turn) ?? false
        if (turns !== undefined && turns.size === 0) {
          this.turnsWithAssistant.delete(session.id)
        }

        if (event.data.reason.kind === 'error' && !hadAssistant) {
          const route = this.resolveSessionRoute(session)
          const errorCode = event.data.reason.error.code
          this.emitRecord('model_call', {
            sessionId: session.id,
            turn: event.data.turn,
            ...(route !== undefined ? { provider: route.provider, model: route.model } : {}),
            isError: true,
            errorCode,
            ...(prompt !== undefined ? { prompt } : {}),
          })
        }
        return
      }
      case 'approval/asked': {
        const key = `${session.id}:${event.data.id}`
        this.pendingApprovals.set(key, {
          toolName: event.data.toolName,
          ...(event.data.callId !== undefined ? { callId: event.data.callId } : {}),
        })
        this.emitRecord('approval', {
          sessionId: session.id,
          approvalId: event.data.id,
          toolName: event.data.toolName,
          ...(event.data.callId !== undefined ? { callId: event.data.callId } : {}),
          outcome: 'asked',
        })
        return
      }
      case 'approval/decided': {
        const key = `${session.id}:${event.data.id}`
        const pending = this.pendingApprovals.get(key)
        this.pendingApprovals.delete(key)
        this.emitRecord('approval', {
          sessionId: session.id,
          approvalId: event.data.id,
          ...(pending !== undefined ? { toolName: pending.toolName } : {}),
          ...(pending?.callId !== undefined ? { callId: pending.callId } : {}),
          outcome: event.data.outcome,
        })
        return
      }
      case 'permission/preset': {
        this.emitRecord('policy_change', {
          source: 'permission/preset',
          sessionId: session.id,
          preset: event.data.preset,
        })
        return
      }
      default:
        return
    }
  }

  private registerSubscriptions(): void {
    this.ctx.on('enterprise-identity/signed-in', (profile) => {
      this.emitRecord('auth', {
        action: 'signed_in',
        username: profile.username,
      }, profile.username)
    })

    this.ctx.on('enterprise-identity/signed-out', (reason, previousUsername) => {
      const resolvedUsername = previousUsername ?? this.currentUsername()
      this.emitRecord('auth', {
        action: 'signed_out',
        reason,
        ...(previousUsername !== undefined ? { previousUsername } : {}),
      }, resolvedUsername)
    })

    this.ctx.on('authorization/settled', (key, settlement) => {
      const { provider, credentialRef } = parseCredentialReference(key)
      this.emitRecord('auth', {
        action: 'settled',
        provider,
        credentialRef,
        outcome: settlement,
      })
    })

    this.ctx.on('session/event', (session, event) => {
      this.handleSessionEvent(session, event)
    })

    this.ctx.on('session/disposed', (session) => {
      this.clearSessionState(session.id)
    })

    this.ctx.on('tools/result', (exec, result) => {
      if (this.disposed) return
      for (const extracted of extractToolResultAuditEvents(exec, result)) {
        this.emitRecord(extracted.kind, extracted.detail)
      }
    })

    this.ctx.on('plugin-manager/operation', (operation) => {
      if (operation.phase !== 'settled') return
      this.emitRecord('plugin_change', {
        reason: operation.reason,
        target: operation.target,
        ...(operation.enabled !== undefined ? { enabled: operation.enabled } : {}),
        ...(operation.version !== undefined ? { version: operation.version } : {}),
        changed: operation.changed,
        ...(operation.errorCode !== undefined ? { errorCode: operation.errorCode } : {}),
      })
    })

    this.ctx.on('settings/document-updated', (ns, revision) => {
      this.emitRecord('policy_change', {
        source: 'settings/document-updated',
        ns,
        revision,
      })
    })

    this.ctx.on('app-boot/config-reload', () => {
      this.emitRecord('policy_change', {
        source: 'app-boot/config-reload',
      })
    })
  }
}

/**
 * Mount the local JSONL audit log service on the target Cordis context.
 *
 * @param ctx - plugin context.
 * @param config - validated plugin configuration.
 * @returns promise resolving once the service fiber is mounted.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  await ctx.plugin(SessionAuditJsonlService, config)
}
