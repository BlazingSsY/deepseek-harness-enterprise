/** Public page-bootstrap options shared by the Host and Client halves. */

import z from '@deepseek-ai/schemastery'

/** Onboarding options after schema defaults are applied. */
export interface Config {
  /** Offer the browser API-key step when no native shell owns credential onboarding. */
  credentialOnboarding: boolean
}

/** Public page-bootstrap payload published by Host and parsed by Client. */
export interface OnboardingBootstrapConfig extends Config {
  /** Run in read-only enterprise intranet mode and suppress first-run onboarding dialogs. */
  enterpriseMode?: boolean
}

/** Validate Host configuration and its public page-bootstrap payload. */
export const Config: z<Partial<Config>, Config> = z.object({
  credentialOnboarding: z.boolean().default(true),
})

/** Validate the public page-bootstrap payload read from {@link ONBOARDING_CONFIG_GLOBAL}. */
export const OnboardingBootstrapConfig: z<Partial<OnboardingBootstrapConfig>, OnboardingBootstrapConfig> = z.object({
  credentialOnboarding: z.boolean().default(true),
  enterpriseMode: z.boolean(),
})

/** Page-global key carrying only the public onboarding options. */
export const ONBOARDING_CONFIG_GLOBAL = '__DSH_MODELS_ONBOARDING__'
