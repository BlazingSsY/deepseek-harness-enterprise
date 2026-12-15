/** Shared provider display order for the composer and command model pickers. */
import type { ENTERPRISE_LLM_PROVIDER_ID } from '@deepseek-ai/dsh-identity-enterprise/provider-id'

/** Intranet provider id typed against identity-enterprise without violating client bundle purity. */
const INTRANET_PROVIDER_ID: typeof ENTERPRISE_LLM_PROVIDER_ID = 'intranet'

function providerRank(id: string): number {
  if (id === INTRANET_PROVIDER_ID) return 0
  if (id === 'deepseek-account') return 1
  if (id === 'deepseek-official') return 2
  return 3
}

/**
 * Put the intranet, account, and official providers first, preserving every other relative order.
 * @param groups - Provider groups in catalog order.
 * @returns a sorted copy; model order within each group is unchanged.
 */
export function orderModelProviders<T extends { readonly id: string }>(groups: readonly T[]): T[] {
  return [...groups].sort((left, right) => providerRank(left.id) - providerRank(right.id))
}
