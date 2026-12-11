/**
 * The enterprise-server profile's command-line provider. A successful parse
 * publishes {@link ENTERPRISE_SERVER_STARTUP_SERVICE}; the webserver and
 * enterprise-server rows inject that service, so help and usage failures start
 * no listener and open no database.
 * @module @deepseek-ai/dsh-enterprise-server-bundle/startup
 */

import { Command } from 'commander'
import type { Context } from '@deepseek-ai/cordis'
import { parseCmdline } from '@deepseek-ai/dsh-cmdline'

/** Stable Cordis plugin name. */
export const name = 'enterprise-server-app-startup'

/** Launcher service required before this app can parse its invocation. */
export const inject = ['cmdlineArgs']

/** Service the webserver and enterprise-server rows wait for before mounting. */
export const ENTERPRISE_SERVER_STARTUP_SERVICE = 'enterpriseServerStartup'

/**
 * Build this app's zero-option command and help. The server's settings come
 * from the environment documented in the profile README, not from flags.
 * @returns a fresh program for one invocation.
 */
function enterpriseServerCommand(): Command {
  return new Command()
    .name('dsh --profile enterprise-server')
    .description('Serve the SQLite-backed enterprise server on its configured listener.')
    .helpOption('-h, --help', 'show this help')
    .addHelpText('after', `
Examples:
  dsh enterprise-server                        serve with environment-provided settings
  DSH_ENTERPRISE_BOOTSTRAP_ADMIN_PASSWORD=... dsh enterprise-server
                                              first start initializes the enterprise database
`)
}

/**
 * Accept an enterprise-server profile invocation and publish readiness.
 * @param ctx - plugin context carrying command-line and exit launcher values.
 */
export function apply(ctx: Context): void {
  const program = enterpriseServerCommand()
  program.action(() => {
    ctx.provide(ENTERPRISE_SERVER_STARTUP_SERVICE, { accepted: true })
  })
  parseCmdline(ctx, program)
}
