#!/usr/bin/env node
/** Tiny in-network mock upstream (OpenAI-compatible subset) for air-gapped E2E verification. */
import { createServer } from 'node:http'

const PORT = 8080
const CHUNKS = 8
const CHUNK_DELAY_MS = 300

const server = createServer((req, res) => {
  let body = ''
  req.on('data', (c) => { body += c })
  req.on('end', () => {
    const url = req.url ?? '/'
    if (req.method === 'GET' && url === '/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-model', object: 'model', owned_by: 'mock' }] }))
      return
    }
    if (req.method === 'POST' && url === '/chat/completions') {
      let parsed = {}
      try { parsed = JSON.parse(body) } catch { /* fall through */ }
      const model = typeof parsed.model === 'string' ? parsed.model : 'mock-model'
      if (parsed.stream === true) {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          'x-mock-upstream': 'sse',
        })
        let index = 0
        const send = () => {
          const done = index >= CHUNKS
          const payload = done
            ? 'data: [DONE]\n\n'
            : `data: ${JSON.stringify({
              id: 'mock-chatcmpl-e2e', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000),
              model, choices: [{ index: 0, delta: { content: `chunk-${index} ` }, finish_reason: null }],
            })}\n\n`
          res.write(payload)
          index += 1
          if (!done) setTimeout(send, CHUNK_DELAY_MS)
          else res.end()
        }
        send()
      } else {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'mock-chatcmpl-e2e', object: 'chat.completion', created: Math.floor(Date.now() / 1000), model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'mock non-stream reply' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 9, completion_tokens: 9, total_tokens: 18 },
        }))
      }
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: `no route ${req.method} ${url}` } }))
  })
})

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[mock-upstream] listening on 0.0.0.0:${PORT} (SSE: ${CHUNKS} chunks x ${CHUNK_DELAY_MS}ms)`)
})
