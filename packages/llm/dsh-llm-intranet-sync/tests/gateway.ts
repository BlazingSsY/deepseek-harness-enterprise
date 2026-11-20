/** Per-test HTTP gateway exercising the actual pi-ai request serializer and SSE parser. */

import { createServer } from 'node:http'
import type { TestContext } from 'vitest'

interface CapturedRequest {
  path: string
  authorization: string | undefined
  body: unknown
}

interface Gateway {
  baseUrl: string
  requests: CapturedRequest[]
  listing: unknown
  status: number
  replies: string[][]
}

/** Start a gateway on an OS-allocated loopback port and register teardown immediately. */
export async function gateway(test: TestContext): Promise<Gateway> {
  const state: Gateway = { baseUrl: '', requests: [], listing: { data: [{ id: 'model', context_window: 8192, max_tokens: 1024 }] }, status: 200, replies: [] }
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => { chunks.push(chunk) })
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      state.requests.push({ path: request.url ?? '', authorization: request.headers.authorization, body: text ? JSON.parse(text) : undefined })
      if (request.method === 'GET') {
        response.writeHead(state.status, { 'content-type': 'application/json' })
        response.end(JSON.stringify(state.listing))
        return
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const frame of state.replies.shift() ?? textReply) response.write(`data: ${frame}\n\n`)
      response.end()
    })
  })
  test.onTestFinished(() => new Promise<void>((resolve, reject) => {
    server.close((error) => { if (error) reject(error); else resolve() })
    server.closeAllConnections()
  }))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('gateway did not bind')
  state.baseUrl = `http://127.0.0.1:${address.port}`
  return state
}

/** Complete text response with provider usage. */
export const textReply = [
  '{"choices":[{"delta":{"role":"assistant","content":"done"},"index":0,"finish_reason":null}]}',
  '{"choices":[{"delta":{},"index":0,"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":1}}',
  '[DONE]',
]

/** A streamed tool call whose JSON arguments cross separate protocol frames. */
export const toolReply = [
  '{"choices":[{"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_test","type":"function","function":{"name":"read_file","arguments":"{\\"path\\":"}}]},"index":0,"finish_reason":null}]}',
  '{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"sample.txt\\"}"}}]},"index":0,"finish_reason":null}]}',
  '{"choices":[{"delta":{},"index":0,"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":10,"completion_tokens":3}}',
  '[DONE]',
]
