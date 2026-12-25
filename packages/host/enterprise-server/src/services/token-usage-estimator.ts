/** Heuristic token estimation and usage normalization for upstream chat responses. */

/** Normalized token accounting numbers extracted from one upstream response. */
export interface TokenUsageNumbers {
  /** Input tokens reported or estimated. */
  promptTokens: number
  /** Output tokens reported or estimated. */
  completionTokens: number
  /** Total tokens reported or computed. */
  totalTokens: number
}

/** Scanner accumulating incremental outputs and the last valid usage frame of one SSE stream. */
export interface StreamingUsageScanner {
  /**
   * Consume one parsed SSE data object.
   * @param chunk - Parsed JSON object from a `data:` frame.
   */
  observeChunk(chunk: Record<string, unknown>): void
  /**
   * Read the last valid usage object observed in the stream.
   * @returns Normalized usage, or undefined when no frame carried valid numbers.
   */
  lastUsage(): TokenUsageNumbers | undefined
  /**
   * Estimate output tokens from all streamed delta text seen so far.
   * @returns Estimated completion tokens; 0 before any text arrives.
   */
  outputTokens(): number
}

interface TextCounts {
  cjkCount: number
  otherCount: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCjkOrFullwidth(codePoint: number): boolean {
  return (
    (codePoint >= 0x3000 && codePoint <= 0x30FF)
    || (codePoint >= 0x3400 && codePoint <= 0x4DBF)
    || (codePoint >= 0x4E00 && codePoint <= 0x9FFF)
    || (codePoint >= 0xF900 && codePoint <= 0xFAFF)
    || (codePoint >= 0xFF00 && codePoint <= 0xFFEF)
    || (codePoint >= 0x20000 && codePoint <= 0x2FA1F)
  )
}

function addTextCounts(counts: TextCounts, text: string): void {
  for (const char of text) {
    const codePoint = char.codePointAt(0)
    if (codePoint === undefined) continue
    if (isCjkOrFullwidth(codePoint)) counts.cjkCount += 1
    else counts.otherCount += 1
  }
}

function countsToTokens(counts: TextCounts): number {
  if (counts.cjkCount + counts.otherCount === 0) return 0
  return Math.max(1, Math.ceil(counts.cjkCount * 0.65 + counts.otherCount * 0.28))
}

/**
 * Estimate tokens for one text using CJK and non-CJK character weights.
 * @param text - Text to measure; empty text yields 0.
 * @returns Estimated token count, at least 1 for non-empty text.
 */
export function estimateTokensFromText(text: string): number {
  const counts: TextCounts = { cjkCount: 0, otherCount: 0 }
  addTextCounts(counts, text)
  return countsToTokens(counts)
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined
}

/**
 * Normalize an OpenAI-style `usage` object into token counts.
 * @param raw - Candidate `usage` value from a response body or SSE frame.
 * @returns Normalized counts when at least one numeric field is valid, otherwise undefined.
 */
export function normalizeChatUsage(raw: unknown): TokenUsageNumbers | undefined {
  if (!isRecord(raw)) return undefined
  const prompt = tokenCount(raw['prompt_tokens'])
  const completion = tokenCount(raw['completion_tokens'])
  const total = tokenCount(raw['total_tokens'])
  if (prompt === undefined && completion === undefined && total === undefined) return undefined
  const promptTokens = prompt ?? 0
  const completionTokens = completion ?? 0
  return {
    promptTokens,
    completionTokens,
    totalTokens: total ?? promptTokens + completionTokens,
  }
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const part of content) {
    if (!isRecord(part)) continue
    if (part['type'] === 'text' && typeof part['text'] === 'string') parts.push(part['text'])
  }
  return parts.join('')
}

function addToolCallsText(counts: TextCounts, toolCalls: unknown): void {
  if (!Array.isArray(toolCalls)) return
  for (const call of toolCalls) {
    if (!isRecord(call)) continue
    const fn = call['function']
    if (isRecord(fn) && typeof fn['arguments'] === 'string') addTextCounts(counts, fn['arguments'])
  }
}

/**
 * Estimate input tokens from a chat completion request body.
 * @param body - Parsed chat completion JSON request object.
 * @returns Estimated prompt tokens including four structural tokens per message.
 */
export function estimatePromptTokens(body: object): number {
  const record = body as Record<string, unknown>
  let total = 0
  let hasInput = false
  const messages = record['messages']
  if (Array.isArray(messages)) {
    for (const message of messages) {
      if (!isRecord(message)) continue
      hasInput = true
      total += 4
      const text = contentText(message['content'])
      if (text.length > 0) total += estimateTokensFromText(text)
    }
  }
  const tools = record['tools']
  if (tools !== undefined) {
    const serialized = JSON.stringify(tools)
    if (serialized.length > 0) {
      hasInput = true
      total += estimateTokensFromText(serialized)
    }
  }
  return hasInput ? Math.max(1, total) : 0
}

/**
 * Estimate completion tokens from a non-streaming chat completion response.
 * @param parsed - Parsed 2xx JSON response object.
 * @returns Estimated output tokens from message content, reasoning, and tool arguments.
 */
export function estimateResponseCompletionTokens(parsed: Record<string, unknown>): number {
  const counts: TextCounts = { cjkCount: 0, otherCount: 0 }
  const choices = parsed['choices']
  if (!Array.isArray(choices)) return 0
  for (const choice of choices) {
    if (!isRecord(choice)) continue
    const message = choice['message']
    if (isRecord(message)) {
      addTextCounts(counts, contentText(message['content']))
      if (typeof message['reasoning_content'] === 'string') addTextCounts(counts, message['reasoning_content'])
      addToolCallsText(counts, message['tool_calls'])
      const fn = message['function_call']
      if (isRecord(fn) && typeof fn['arguments'] === 'string') addTextCounts(counts, fn['arguments'])
    }
    if (typeof choice['text'] === 'string') addTextCounts(counts, choice['text'])
  }
  return countsToTokens(counts)
}

function observeDelta(counts: TextCounts, delta: Record<string, unknown>): void {
  if (typeof delta['content'] === 'string') addTextCounts(counts, delta['content'])
  if (typeof delta['reasoning_content'] === 'string') addTextCounts(counts, delta['reasoning_content'])
  addToolCallsText(counts, delta['tool_calls'])
  const fn = delta['function_call']
  if (isRecord(fn) && typeof fn['arguments'] === 'string') addTextCounts(counts, fn['arguments'])
}

/**
 * Create an SSE usage scanner that remembers the last valid usage frame and
 * accumulates streamed delta text for fallback estimation.
 * @returns Scanner for one streaming response.
 */
export function createStreamingUsageScanner(): StreamingUsageScanner {
  const counts: TextCounts = { cjkCount: 0, otherCount: 0 }
  let last: TokenUsageNumbers | undefined
  return {
    observeChunk(chunk) {
      const usage = normalizeChatUsage(chunk['usage'])
      if (usage !== undefined) last = usage
      const choices = chunk['choices']
      if (!Array.isArray(choices)) return
      for (const choice of choices) {
        if (!isRecord(choice)) continue
        const delta = choice['delta']
        if (isRecord(delta)) observeDelta(counts, delta)
      }
    },
    lastUsage() {
      return last
    },
    outputTokens() {
      return countsToTokens(counts)
    },
  }
}
