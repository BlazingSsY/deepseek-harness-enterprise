/**
 * Host Remote service that rewrites a composer draft into a clearer prompt.
 *
 * The call is an auxiliary one-shot model request: it never activates or submits
 * to the Agent. Because its input reaches a model, the exact route, system prompt,
 * and wrapped draft are retained in the Session log before dispatch, and the
 * returned text is retained before it reaches the composer.
 */
import { Context, type Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { BlockAssembler, type GenerateOptions, type RequestUserInput, type TextBlock } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-settings'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import type {} from '@deepseek-ai/dsh-session'
import { deadline } from '@deepseek-ai/dsh-timeout'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import { ENHANCE_SYSTEM, enhanceUserInput } from './prompt.ts'
import type { EnhanceRequest, EnhanceRequestRecord, EnhanceResultRecord, EnhanceSnapshot } from './types.ts'

export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Experimental prompt-enhancement Remote controller. */
    promptEnhanceController: PromptEnhanceController
  }
}

/** Bounds applied before dispatching one enhancement call. */
export interface Config {
  /** Maximum accepted draft length in UTF-16 code units. */
  maxInputChars: Volatile<number>
  /** Output-token cap requested for one enhancement. */
  maxOutputTokens: Volatile<number>
  /** End-to-end deadline for one enhancement call, in milliseconds. */
  timeoutMs: Volatile<number>
}

/** Cancellation code carried by the enhancement deadline. */
const TIMEOUT_CODE = 'PROMPT_ENHANCE_TIMEOUT'

/** Assemble only text blocks; a reasoning block never enters the returned prompt. */
function assembledText(assembler: BlockAssembler): string {
  return assembler.blocks()
    .filter((block): block is TextBlock => block.type === 'text')
    .map(block => block.text)
    .join('')
}

/** Enhancement calls never activate or submit to an Agent. */
export default class PromptEnhanceController extends TypertRemoteService {
  static inject = ['llm', 'agentDefaultModel', 'sessions', 'typert']
  static Config = z.object({
    maxInputChars: z.natural().min(1).default(8_000).volatile(),
    maxOutputTokens: z.natural().min(1).default(4_096).volatile(),
    timeoutMs: z.natural().min(1).default(60_000).volatile(),
  })

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'promptEnhanceController', { namespace: 'promptEnhance' })
    ctx.inject(['settings'], (child) => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
  }

  /**
   * Read the draft bound the Client must respect before submitting.
   * @returns the maximum accepted draft length in UTF-16 code units.
   */
  @Remote
  limits(): EnhanceSnapshot {
    return { maxInputChars: this.config.maxInputChars.get() }
  }

  /**
   * Rewrite one draft into a clearer prompt through the default model route.
   * @param request - the Session that logs this call and the trimmed draft text.
   * @param signal - Client cancellation or Remote contribution disposal.
   * @returns the rewritten prompt text, without adding a conversational turn.
   * @throws {RemoteError} on an empty or oversized draft, an unavailable Session,
   * or a route, provider, or output failure that omits the draft and response.
   */
  @Remote
  async enhance(request: EnhanceRequest, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted()
    const text = request.text.trim()
    if (text === '') throw new RemoteError('promptEnhance/empty-input', 'The draft is empty', {})
    const maxInputChars = this.config.maxInputChars.get()
    if (text.length > maxInputChars) {
      throw new RemoteError('promptEnhance/input-too-large', 'The draft exceeds the configured limit', { maxInputChars })
    }
    const session = this.ctx.sessions.get(request.sessionId)
    if (session === undefined) {
      throw new RemoteError('promptEnhance/session-unavailable', 'No live Session can record this call', {})
    }

    const system = ENHANCE_SYSTEM
    const input = enhanceUserInput(text)
    const maxTokens = this.config.maxOutputTokens.get()
    try {
      const route = this.ctx.agentDefaultModel.currentSelection()
      if (route === undefined) {
        throw new RemoteError('promptEnhance/failed', 'Select an available model before enhancing a prompt', {
          reason: 'model-unavailable',
        })
      }
      using timeout = deadline(signal, this.config.timeoutMs.get(), TIMEOUT_CODE)
      const prepared = await this.ctx.llm.prepareCall({ ...route, maxTokens }, timeout.signal)
      timeout.signal.throwIfAborted()

      const record: EnhanceRequestRecord = {
        provider: prepared.config.provider, model: prepared.config.model, system, input, maxTokens,
      }
      // Retain the exact model-visible input before dispatch so the call is reconstructable.
      const requestSeq = appendPluginRecord(session, 'plugin:client-ui-prompt-enhance/request', deepFreeze(structuredClone(record)))

      const messages: RequestUserInput[] = [{ role: 'user', content: [{ type: 'text', text: input }] }]
      const options: GenerateOptions = deepFreeze({
        ...prepared.config, system, messages, sessionId: request.sessionId, signal: timeout.signal,
      })
      const assembler = new BlockAssembler()
      for await (const chunk of prepared.stream(options)) {
        timeout.signal.throwIfAborted()
        assembler.push(chunk)
      }
      timeout.signal.throwIfAborted()

      const finish = assembler.finish
      if (finish.kind !== 'stop') {
        throw new RemoteError('promptEnhance/failed', 'Enhancement did not finish normally', { reason: `finish:${finish.kind}` })
      }
      const output = assembledText(assembler).trim()
      if (output === '') {
        throw new RemoteError('promptEnhance/failed', 'Enhancement returned empty output', { reason: 'empty-output' })
      }

      const result: EnhanceResultRecord = { requestSeq, output, finish: finish.kind }
      appendPluginRecord(session, 'plugin:client-ui-prompt-enhance/result', deepFreeze(structuredClone(result)))
      return output
    } catch (error) {
      // A caller abort surfaces as cancellation, not a domain failure.
      signal.throwIfAborted()
      if (error instanceof RemoteError) throw error
      const reason = error instanceof Error ? error.message : String(error)
      throw new RemoteError('promptEnhance/failed', 'Prompt enhancement failed', { reason }, { cause: error })
    }
  }
}
