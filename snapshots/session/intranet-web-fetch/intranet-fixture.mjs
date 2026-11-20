/** Local gateway and knowledge-site fixtures for an actual dsh tool loop. */
import assert from 'node:assert/strict'
import * as IntranetSync from '@deepseek-ai/dsh-llm-intranet-sync'
import { IntranetFetchProvider } from '@deepseek-ai/dsh-web-fetch-http/src/intranet-provider.ts'
import { applyLoopbackServerEffect } from '../loopback-fixture-server.mjs'

/** Loader identity for the scenario's HTTP fixtures. */
export const name = 'intranet-snapshot-fixture'
/** Registries receiving the production providers. */
export const inject = ['web', 'llm']

const APPROVED = 'http://approved.test:43119/policy.html'
const BLOCKED = 'http://blocked.test:43119/private.html'
const LIMITS = { maxResponseBytes: 5000000, maxBodyChars: 100000, timeoutMs: 30000,
  maxRedirects: 0, userAgent: 'deepseek-harness-intranet-snapshot' }

function toolReply(id, url) {
  const argumentsText = JSON.stringify({ url })
  return [
    { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [
      { index: 0, id, type: 'function', function: { name: 'web_fetch', arguments: argumentsText.slice(0, 8) } },
    ] }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: argumentsText.slice(8) } }] }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 5 } },
  ]
}

/**
 * Start OS-assigned listeners and register the production fetch and model adapters.
 * @param ctx Cordis context owning all listeners, routes and active requests.
 */
export async function apply(ctx) {
  // JSON-quoted runtime context retains a portable spelling of the real workspace.
  ctx.on('agent/created', async ({ agent }) => {
    agent.session.append('working-directory/change', { cwd: process.cwd().replaceAll('\\', '/') })
  })
  let port
  let modelCalls = 0
  let pageCalls = 0
  await applyLoopbackServerEffect(ctx, {
    label: 'intranet-snapshot-fixture',
    onListening(address) { port = address.port },
    onCleanup() {},
    requestListener(request, response) {
      if (request.url === '/policy.html') {
        pageCalls++
        assert.equal(request.headers.authorization, 'Bearer knowledge-fixture')
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        response.end('<h1>Internal policy</h1><p>Back up project data before changing the deployment.</p>')
        return
      }
      if (request.url === '/v1/models') {
        assert.equal(request.headers.authorization, 'Bearer gateway-fixture')
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ data: [{ id: 'intranet-fixture', context_window: 32768, max_tokens: 2048 }] }))
        return
      }
      if (request.url !== '/v1/chat/completions') { response.writeHead(404).end(); return }
      const chunks = []
      request.on('data', chunk => chunks.push(chunk))
      request.on('end', () => {
        try {
          assert.equal(request.headers.authorization, 'Bearer gateway-fixture')
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          assert.equal(body.model, 'intranet-fixture')
          assert(body.tools.some(tool => tool.function.name === 'web_fetch'))
          const results = body.messages.filter(message => message.role === 'tool')
          const index = modelCalls++
          assert.equal(results.length, index)
          if (index > 0) {
            assert.equal(results[0].tool_call_id, 'call_approved')
            assert.match(JSON.stringify(results[0].content), /Internal policy/)
          }
          if (index > 1) {
            assert.equal(results[1].tool_call_id, 'call_blocked')
            assert.match(JSON.stringify(results[1].content), /not in the approved intranet origins/)
            assert.equal(pageCalls, 1)
          }
          assert(index < 3, 'Unexpected additional model request')
          const frames = index === 0 ? toolReply('call_approved', APPROVED) : index === 1 ? toolReply('call_blocked', BLOCKED) : [
            { choices: [{ index: 0, delta: { role: 'assistant', content: 'The approved policy requires a backup before deployment changes. The other site was blocked by the intranet allowlist.' }, finish_reason: null }] },
            { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 40, completion_tokens: 25 } },
          ]
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          for (const frame of frames) response.write(`data: ${JSON.stringify(frame)}\n\n`)
          response.end('data: [DONE]\n\n')
        } catch (error) {
          response.writeHead(500, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: { message: error.message } }))
        }
      })
    },
  })
  const provider = new IntranetFetchProvider(LIMITS, [{ origin: `http://approved.test:${port}`, apiKeyEnv: 'KNOWLEDGE_KEY' }],
    async reference => { assert.equal(reference, 'KNOWLEDGE_KEY'); return 'knowledge-fixture' },
    async hostname => { assert.equal(hostname, 'approved.test'); return [{ address: '127.0.0.1', family: 4 }] })
  ctx.effect(() => () => provider.dispose())
  ctx.web.registerFetchProvider({ id: provider.id, available: () => provider.available(), async fetch(request, signal) {
    assert([APPROVED, BLOCKED].includes(request.url), 'Unexpected model-visible URL')
    const transport = new URL(request.url)
    transport.port = String(port)
    const result = await provider.fetch({ ...request, url: transport.href }, signal)
    return { ...result, url: request.url }
  } })
  if (process.env.DSH_SNAPSHOT === 'record') {
    await ctx.plugin(IntranetSync, { baseUrl: `http://127.0.0.1:${port}`, apiKey: 'gateway-fixture',
      providerId: 'intranet-snapshot', displayName: 'Intranet snapshot gateway', fallbackModels: [] })
  }
}
