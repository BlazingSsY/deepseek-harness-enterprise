/**
 * Default model selection for an Agent without a session-specific selection.
 *
 * @module @deepseek-ai/dsh-agent-default-model
 */
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-identity-enterprise'

import type { Volatile } from '@deepseek-ai/cordis'

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-config-editor'
import {
  cloneModelSelection,
  sameModelSelection,
  UserSelectionStore,
} from './user-store.ts'

export { UserSelectionSaveError, UserSelectionStore } from './user-store.ts'
export type { UserSelectionLogger } from './user-store.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Default model selection for Agents created without an explicit model. */
    agentDefaultModel: AgentDefaultModelConfig
  }
}

/** Default model selection supplied by plugin configuration. */
export interface Config {
  /** Registered provider route. */
  provider: Volatile<string | undefined>
  /** Provider-owned model id. */
  model: Volatile<string | undefined>
  /** Adapter-owned reasoning effort; omission follows the provider default. */
  reasoningEffort: Volatile<string | undefined>
}

/**
 * Owns the default model selection independently of any Host or transport.
 * Each operation reads the owning Config references or per-user enterprise state.
 */
export class AgentDefaultModelConfig extends Service {
  private saves: Promise<void> = Promise.resolve()
  private readonly enterpriseSelections = new Map<string, ModelSelection>()
  private readonly userStore: UserSelectionStore
  private activeEnterpriseUserId: string | undefined
  private activeEnterpriseSelection: ModelSelection | undefined

  static Config = z.object({
    provider: z.string().volatile(),
    model: z.string().volatile(),
    reasoningEffort: z.string().volatile(),
  })

  constructor(private readonly ownerContext: Context, private config: Config) {
    super(ownerContext, 'agentDefaultModel')
    this.userStore = new UserSelectionStore(ownerContext.logger)

    ownerContext.inject(['settings'], (child) => { child.effect(() => child.settings.configure({ auto: false }, ownerContext.fiber)) })
    ownerContext.effect(() => () => this.saves, 'agent-default-model.saves')
  }

  /**
   * Load persisted per-user enterprise selections before callers read defaults.
   * @returns completion after the initial store read settles.
   */
  protected async [Service.init](): Promise<void> {
    const loaded = await this.userStore.readAll()
    for (const [userId, stored] of loaded) {
      this.enterpriseSelections.set(userId, stored)
    }
    this.ctx.on('enterprise-identity/signed-in', (profile) => {
      this.syncEnterpriseUser(profile.userId)
    })
    this.ctx.on('enterprise-identity/signed-out', () => {
      // Q44: Clear only the active in-memory reference; keep persisted per-user entries on disk.
      this.activeEnterpriseUserId = undefined
      this.activeEnterpriseSelection = undefined
    })
    const userId = this.ctx.get('enterpriseIdentity')?.profile?.userId
    if (userId !== undefined) this.syncEnterpriseUser(userId)
  }

  private syncEnterpriseUser(userId: string): ModelSelection | undefined {
    this.activeEnterpriseUserId = userId
    const stored = this.enterpriseSelections.get(userId)
    this.activeEnterpriseSelection = stored === undefined ? undefined : { ...stored }
    return this.activeEnterpriseSelection
  }

  /**
   * Read the current default model selection.
   * @returns a detached provider, model, and optional reasoning selection, or undefined when none is selected.
   */
  currentSelection(): ModelSelection | undefined {
    const identity = this.ctx.get('enterpriseIdentity')
    if (identity !== undefined) {
      const userId = identity.profile?.userId
      if (userId === undefined) {
        this.activeEnterpriseUserId = undefined
        this.activeEnterpriseSelection = undefined
        return undefined
      }
      const active = this.activeEnterpriseUserId === userId
        ? this.activeEnterpriseSelection
        : this.syncEnterpriseUser(userId)
      return active === undefined ? undefined : { ...active }
    }
    const provider = this.config.provider.get()
    const model = this.config.model.get()
    if (provider === undefined || model === undefined) return undefined
    const reasoningEffort = this.config.reasoningEffort.get()
    return cloneModelSelection({
      provider, model,
      ...reasoningEffort === undefined ? {} : { reasoningEffort },
    })
  }

  /**
   * Save the complete default model selection. A deployment without a configuration
   * editor keeps its composition entry. Saves commit in submission order; a failed
   * save rejects its caller without blocking later saves.
   * @param next - resolved selection accepted by an entry point.
   * @returns fulfillment after the optional profile or per-user store write settles.
   */
  async saveSelection(next: ModelSelection): Promise<void> {
    const identity = this.ctx.get('enterpriseIdentity')
    if (identity !== undefined) {
      const userId = identity.profile?.userId
      if (userId === undefined) return
      const candidate = cloneModelSelection(next)
      await this.enqueueSave(async () => {
        if (sameModelSelection(this.enterpriseSelections.get(userId), candidate)) return
        await this.userStore.write(userId, candidate)
        this.enterpriseSelections.set(userId, candidate)
        if (this.activeEnterpriseUserId === userId) this.activeEnterpriseSelection = candidate
      })
      return
    }
    const config = {
      provider: next.provider, model: next.model,
      ...next.reasoningEffort === undefined ? {} : { reasoningEffort: String(next.reasoningEffort) },
    }
    await this.writeConfig(() => config)
  }

  /**
   * Clear the current default model selection for the active deployment or user.
   * @returns fulfillment after the optional profile or per-user store clear settles.
   */
  async clearSelection(): Promise<void> {
    const identity = this.ctx.get('enterpriseIdentity')
    if (identity !== undefined) {
      const userId = identity.profile?.userId
      if (userId === undefined) return
      await this.enqueueSave(async () => {
        if (!this.enterpriseSelections.has(userId)) return
        await this.userStore.clear(userId)
        this.enterpriseSelections.delete(userId)
        if (this.activeEnterpriseUserId === userId) this.activeEnterpriseSelection = undefined
      })
      return
    }
    await this.writeConfig(() => ({}))
  }

  private async writeConfig(change: () => Record<string, string>): Promise<void> {
    const entry = this.ownerContext.fiber.entry
    if (entry === undefined) return
    const editor = this.ctx.get('configEditor')
    if (editor === undefined) return
    await this.enqueueSave(() => editor.edit(entry, change))
  }

  private enqueueSave(operation: () => Promise<void>): Promise<void> {
    const saved = this.saves.then(operation)
    this.saves = saved.catch(() => {})
    return saved
  }
}

export default AgentDefaultModelConfig
