/** Shared provider display order for the composer and command model pickers. */

/** Canonical enterprise intranet provider id. */
const INTRANET_PROVIDER_ID = 'intranet'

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
