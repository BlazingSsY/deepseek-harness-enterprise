/** Browser-safe request, record, and failure types for the prompt-enhance Remote namespace. */
import type { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-typert-protocol'

/** One draft submitted for enhancement, bound to the Session that will log the call. */
export interface EnhanceRequest {
  /** Session whose log records this auxiliary model call; enhancement happens before its next turn. */
  readonly sessionId: SessionId
  /** Raw draft the user typed into the composer, without surrounding whitespace. */
  readonly text: string
}

/** Authoritative limits the Client reads before submitting a draft. */
export interface EnhanceSnapshot {
  /** Maximum accepted draft length in UTF-16 code units. */
  readonly maxInputChars: number
}

/** Model-visible request retained in the Session log before dispatch. */
export interface EnhanceRequestRecord {
  /** Registered provider route that produced the enhancement. */
  readonly provider: string
  /** Provider-owned model id that produced the enhancement. */
  readonly model: string
  /** System prompt sent verbatim to the model. */
  readonly system: string
  /** Single user message text carrying the wrapped draft. */
  readonly input: string
  /** Output-token cap requested for this call. */
  readonly maxTokens: number
}

/** Successful enhancement retained in the Session log before it reaches the composer. */
export interface EnhanceResultRecord {
  /** Sequence of the matching {@link EnhanceRequestRecord}. */
  readonly requestSeq: SessionSeq
  /** Complete enhanced text returned to the Client. */
  readonly output: string
  /** Terminal finish kind the provider reported. */
  readonly finish: string
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** The draft was empty after trimming. */
    'promptEnhance/empty-input': Record<string, never>
    /** The draft exceeded the configured character limit. */
    'promptEnhance/input-too-large': { readonly maxInputChars: number }
    /** No live Session could record this model-visible call. */
    'promptEnhance/session-unavailable': Record<string, never>
    /** The model route was unavailable, failed, or returned unusable output. */
    'promptEnhance/failed': { readonly reason: string }
  }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    /** Enhancement input, retained before dispatch so a logged call is reconstructable. */
    'plugin:client-ui-prompt-enhance/request': EnhanceRequestRecord
    /** Successful enhancement, retained before it is returned to the composer. */
    'plugin:client-ui-prompt-enhance/result': EnhanceResultRecord
  }
}
