/** Host configuration and page bootstrap for Models credential onboarding. */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-app-boot'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { type Config, ONBOARDING_CONFIG_GLOBAL } from './onboarding-config.ts'

export { Config } from './onboarding-config.ts'

/**
 * Publish the credential-onboarding and enterprise-mode choices before browser plugins activate.
 * @param ctx - Host context collecting the page's initialization data.
 * @param config - plugin options with schema defaults applied by the Loader.
 */
export function apply(ctx: Context, config: Config): void {
  ctx.on('webserver/index-inject', (table) => {
    const enterpriseMode = ctx.get('enterpriseConfig') !== undefined
    table.push({
      kind: 'global',
      name: ONBOARDING_CONFIG_GLOBAL,
      value: enterpriseMode
        ? { credentialOnboarding: config.credentialOnboarding, enterpriseMode: true }
        : { credentialOnboarding: config.credentialOnboarding },
    })
  })
}
