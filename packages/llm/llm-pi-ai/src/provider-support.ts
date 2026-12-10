/** Shared route construction for discovery-backed provider plugins. */

export { ModelProfileConfig, resolveProfiles } from './config.ts'
export type { PiAiModelProfile, ResolvedPiAiProviderProfile } from './config.ts'
export { createContextAdapter } from './context-adapter.ts'
export type { ContextAdapterOptions } from './context-adapter.ts'
export { discoverModels, readBounded, readListing } from './discovery.ts'
export { readGatewayHttpFailure } from './provider-error.ts'
export { MODEL_NOT_FOUND_CODE } from './stream.ts'
