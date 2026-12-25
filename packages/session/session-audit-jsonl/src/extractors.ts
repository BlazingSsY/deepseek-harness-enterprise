/**
 * Pure event extraction and allowlist payload builders for the seven audit kinds.
 *
 * @module @deepseek-ai/dsh-session-audit-jsonl/extractors
 */

import type { ContentBlock, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { AuthorizationSettlement } from '@deepseek-ai/dsh-authorization'
import type { EnterpriseSignOutReason } from '@deepseek-ai/dsh-identity-enterprise'
import type { PluginOperation } from '@deepseek-ai/dsh-plugin-manager'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import { redactCommandCredentials } from './redact.ts'

/** Canonical top-level audit category names. */
export type AuditEventKind =
  | 'auth'
  | 'model_call'
  | 'shell_command'
  | 'file_write'
  | 'approval'
  | 'plugin_change'
  | 'policy_change'

/** Audit detail payload for authentication and credential authorization events. */
export type AuthAuditDetail =
  | { readonly action: 'signed_in'; readonly username: string }
  | { readonly action: 'signed_out'; readonly reason: EnterpriseSignOutReason; readonly previousUsername?: string }
  | { readonly action: 'settled'; readonly provider: string; readonly credentialRef: string; readonly outcome: AuthorizationSettlement }

/** Audit detail payload for a model call or failed model turn. */
export interface ModelCallAuditDetail {
  /** Session identifier owning the turn. */
  readonly sessionId: string
  /** 1-based turn counter within the session. */
  readonly turn: number
  /** 1-based step counter within the turn, present on completed steps. */
  readonly step?: number
  /** Model provider route name when known. */
  readonly provider?: string
  /** Model identifier when known. */
  readonly model?: string
  /** Token usage reported for the model call, when available. */
  readonly usage?: TokenUsage
  /** Present and `true` when the assistant response was interrupted. */
  readonly interrupted?: true
  /** Present and `true` when a turn ended in error without producing an assistant message. */
  readonly isError?: true
  /** LLM failure code when `isError` is `true`. */
  readonly errorCode?: string
  /** User prompt text included only when `includeConversationBody` is enabled. */
  readonly prompt?: string
  /** Assistant response text included only when `includeConversationBody` is enabled. */
  readonly response?: string
}

/** Audit detail payload for shell command tool results (`bash` / `pwsh`). */
export interface ShellCommandAuditDetail {
  /** Session identifier owning the agent execution, when available. */
  readonly sessionId?: string
  /** Tool call identifier. */
  readonly callId: string
  /** Shell tool name (`bash` or `pwsh`). */
  readonly toolName: 'bash' | 'pwsh'
  /** Command string after credential redaction. */
  readonly command: string
  /** Whether the command invocation ended with an error. */
  readonly isError: boolean
}

/** Audit detail payload for write-oriented file tool results. */
export interface FileWriteAuditDetail {
  /** Session identifier owning the agent execution, when available. */
  readonly sessionId?: string
  /** Tool call identifier. */
  readonly callId: string
  /** Normalized write operation kind. */
  readonly operation: 'write' | 'edit' | 'patch'
  /** Target file path extracted from tool metadata or arguments. */
  readonly path: string
  /** Whether the file write invocation ended with an error. */
  readonly isError: boolean
}

/** Audit detail payload for tool approval prompts and decisions. */
export interface ApprovalAuditDetail {
  /** Session identifier owning the approval lifecycle. */
  readonly sessionId: string
  /** Unique approval request identifier. */
  readonly approvalId: string
  /** Tool name awaiting or receiving approval, when known. */
  readonly toolName?: string
  /** Associated tool call identifier, when provided. */
  readonly callId?: string
  /** Approval lifecycle status (`asked` or settled outcome). */
  readonly outcome: 'asked' | ApprovalOutcome
}

/** Audit detail payload for settled plugin manager operations. */
export interface PluginChangeAuditDetail {
  /** Operation category reported by the plugin manager. */
  readonly reason: PluginOperation['reason']
  /** Target plugin id or package name, or null when unrecognized. */
  readonly target: string | null
  /** Resulting enabled state when applicable. */
  readonly enabled?: boolean
  /** Package version associated with the settled operation, when known. */
  readonly version?: string
  /** Whether the operation modified profile state. */
  readonly changed: boolean
  /** Failure code when the settled operation reported an error. */
  readonly errorCode?: string
}

/** Audit detail payload for runtime policy, preset, and configuration changes. */
export type PolicyChangeAuditDetail =
  | { readonly source: 'permission/preset'; readonly sessionId: string; readonly preset: string }
  | { readonly source: 'settings/document-updated'; readonly ns: string; readonly revision: number }
  | { readonly source: 'app-boot/config-reload' }

/** Union of all structured audit record detail payloads. */
export type AuditEventDetail =
  | AuthAuditDetail
  | ModelCallAuditDetail
  | ShellCommandAuditDetail
  | FileWriteAuditDetail
  | ApprovalAuditDetail
  | PluginChangeAuditDetail
  | PolicyChangeAuditDetail

/** Single JSONL audit record written to disk. */
export interface AuditRecord {
  /** UTC ISO 8601 timestamp when the event was observed. */
  readonly ts: string
  /** Authenticated enterprise username at event time, or null when unauthenticated. */
  readonly username: string | null
  /** Audit category identifying the detail payload. */
  readonly kind: AuditEventKind
  /** Structured, credential-redacted event detail. */
  readonly detail: AuditEventDetail
}

/** Prepared audit entry prior to assigning timestamp, username, and serialization. */
export interface ExtractedAuditEvent {
  /** Audit category identifying the detail payload. */
  readonly kind: AuditEventKind
  /** Structured event detail. */
  readonly detail: AuditEventDetail
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readStringProperty(record: Record<string, unknown> | undefined, key: string): string | undefined {
  if (record === undefined) return undefined
  const value = record[key]
  return typeof value === 'string' ? value : undefined
}

/**
 * Join plain text content blocks into a single newline-delimited string.
 *
 * @param blocks - structured LLM message content blocks.
 * @returns concatenated text content.
 */
export function extractTextContent(blocks: readonly ContentBlock[]): string {
  return blocks
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('\n')
}

/**
 * Parse `provider` and `credentialRef` from a branded credential key (`<scope>/<id>`).
 *
 * @param key - credential key emitted by `authorization/settled`.
 * @returns provider scope and credential identifier pair.
 */
export function parseCredentialReference(key: string): { readonly provider: string; readonly credentialRef: string } {
  const slashIndex = key.indexOf('/')
  if (slashIndex > 0 && slashIndex < key.length - 1) {
    return {
      provider: key.slice(0, slashIndex),
      credentialRef: key.slice(slashIndex + 1),
    }
  }
  return { provider: key, credentialRef: key }
}

const PATCH_HEADER_PREFIXES = [
  '*** Add File: ',
  '*** Update File: ',
  '*** Delete File: ',
  '*** Move to: ',
] as const

function extractPatchPathsFromInput(input: string): string[] {
  const paths: string[] = []
  const seen = new Set<string>()
  for (const rawLine of input.split(/\r?\n/u)) {
    const line = rawLine.trim()
    for (const prefix of PATCH_HEADER_PREFIXES) {
      if (!line.startsWith(prefix)) continue
      const target = line.slice(prefix.length).trim()
      if (target.length > 0 && !seen.has(target)) {
        seen.add(target)
        paths.push(target)
      }
      break
    }
  }
  return paths
}

function extractPatchPaths(exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>): string[] {
  if (isPlainRecord(result.value)) {
    if (Array.isArray(result.value.affectedPaths)) {
      const fromValue = result.value.affectedPaths.filter((item): item is string => typeof item === 'string' && item.length > 0)
      if (fromValue.length > 0) return [...new Set(fromValue)]
    }
    if (Array.isArray(result.value.operations)) {
      const fromOps: string[] = []
      for (const entry of result.value.operations) {
        if (!isPlainRecord(entry)) continue
        const target = readStringProperty(entry, 'destination') ?? readStringProperty(entry, 'path')
        if (target !== undefined && target.length > 0 && !fromOps.includes(target)) {
          fromOps.push(target)
        }
      }
      if (fromOps.length > 0) return fromOps
    }
  }

  if (isPlainRecord(exec.arguments)) {
    const rawPatch = readStringProperty(exec.arguments, 'input')
    if (rawPatch !== undefined) {
      return extractPatchPathsFromInput(rawPatch)
    }
  }
  return []
}

function buildFileWriteDetail(
  exec: Readonly<ToolExecution>,
  result: Readonly<ToolExecutionResult>,
  operation: 'write' | 'edit' | 'patch',
  path: string,
): ExtractedAuditEvent {
  const sessionId = exec.agent?.id
  return {
    kind: 'file_write',
    detail: {
      ...(sessionId !== undefined ? { sessionId } : {}),
      callId: exec.callId,
      operation,
      path,
      isError: result.isError,
    },
  }
}

/**
 * Extract zero or more audit events from a finished tool execution.
 *
 * Captures credential-redacted `bash`/`pwsh` shell commands as `shell_command`
 * and write-oriented `write`, `edit`, `apply_patch`, or mutating `str_replace_editor`
 * calls as `file_write` without recording file contents or read operations.
 *
 * @param exec - immutable tool execution record.
 * @param result - normalized tool execution result.
 * @returns list of audit events produced for this tool result.
 */
export function extractToolResultAuditEvents(
  exec: Readonly<ToolExecution>,
  result: Readonly<ToolExecutionResult>,
): ExtractedAuditEvent[] {
  const args = isPlainRecord(exec.arguments) ? exec.arguments : undefined
  const meta = isPlainRecord(result.meta) ? result.meta : undefined
  const sessionId = exec.agent?.id

  if (exec.name === 'bash' || exec.name === 'pwsh') {
    const rawCommand = readStringProperty(args, 'command') ?? ''
    return [{
      kind: 'shell_command',
      detail: {
        ...(sessionId !== undefined ? { sessionId } : {}),
        callId: exec.callId,
        toolName: exec.name,
        command: redactCommandCredentials(rawCommand),
        isError: result.isError,
      },
    }]
  }

  if (exec.name === 'write') {
    const path = readStringProperty(meta, 'path')
      ?? readStringProperty(args, 'file_path')
      ?? readStringProperty(args, 'path')
      ?? ''
    return [buildFileWriteDetail(exec, result, 'write', path)]
  }

  if (exec.name === 'edit') {
    const path = readStringProperty(args, 'file_path')
      ?? readStringProperty(meta, 'path')
      ?? readStringProperty(args, 'path')
      ?? ''
    return [buildFileWriteDetail(exec, result, 'edit', path)]
  }

  if (exec.name === 'str_replace_editor') {
    const command = readStringProperty(args, 'command')
    if (command !== 'create' && command !== 'str_replace' && command !== 'insert') {
      return []
    }
    const path = readStringProperty(args, 'path') ?? readStringProperty(meta, 'path') ?? ''
    const operation = command === 'create' ? 'write' : 'edit'
    return [buildFileWriteDetail(exec, result, operation, path)]
  }

  if (exec.name === 'apply_patch') {
    const paths = extractPatchPaths(exec, result)
    if (paths.length === 0) {
      return result.isError ? [buildFileWriteDetail(exec, result, 'patch', '')] : []
    }
    return paths.map(path => buildFileWriteDetail(exec, result, 'patch', path))
  }

  return []
}
