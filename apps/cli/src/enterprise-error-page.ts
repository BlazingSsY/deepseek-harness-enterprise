/** Web response used when enterprise configuration prevents profile activation. */
import { Context } from '@deepseek-ai/cordis'
import { provideCmdline } from '@deepseek-ai/dsh-cmdline'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import * as webStartup from '@deepseek-ai/dsh-web-app/startup'
import { createProcessShutdown } from './process-shutdown.ts'

/**
 * Serve the administrator message on the ordinary Web listener with the invocation's bind and TLS flags.
 * @param args - Web arguments after the profile selector.
 * @returns Once the listener is ready or the Web command has printed a usage error.
 */
export async function serveEnterpriseConfigError(args: readonly string[]): Promise<void> {
  const ctx = new Context()
  const shutdown = createProcessShutdown(() => ctx.fiber.dispose())
  try {
    provideCmdline(ctx, { args, exit: (code) => { process.exitCode = code } })
    await ctx.plugin(webStartup)
    const flags = ctx.get(webStartup.WEB_STARTUP_SERVICE) as webStartup.WebStartupValues | undefined
    if (flags === undefined) {
      await ctx.fiber.dispose()
      return
    }
    await ctx.plugin(WebServer, {
      host: flags.host ?? '127.0.0.1', port: flags.port ?? 3080,
      ...(flags.tls === undefined ? {} : { tls: flags.tls }),
    })
    ctx.effect(() => ctx.webServer.registerFallback({
      auth: 'anonymous',
      handler: (_request, response) => {
        response.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        response.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>企业配置错误</title><p>企业配置缺失或无效，请联系管理员。</p></html>')
      },
    }))
    ctx.effect(() => {
      const interrupt = (): void => { shutdown.interrupt(130) }
      const terminate = (): void => { shutdown.interrupt(0) }
      process.on('SIGINT', interrupt)
      process.on('SIGTERM', terminate)
      return () => {
        process.off('SIGINT', interrupt)
        process.off('SIGTERM', terminate)
      }
    })
    console.log(`dsh web: ${flags.publicUrl ?? ctx.webServer.getOrigin()}`)
  } catch (error) {
    await ctx.fiber.dispose()
    throw error
  }
}
