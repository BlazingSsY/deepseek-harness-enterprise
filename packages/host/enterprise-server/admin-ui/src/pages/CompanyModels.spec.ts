/** Unit tests for the company model configuration drawer helpers and review regressions (B2/B3/B4). */
import { describe, expect, it, vi } from 'vitest'
import type { Model, OrgCompany } from '../api.ts'
import {
  availableModels,
  computeInitialGrantedIds,
  effectiveModelState,
  excludedScopeLabel,
  executeCompanyModelSave,
  findOrphanedModels,
  grantedTo,
  hasCompanyModelChanges,
  isEnabledInDraft,
  narrowingTagText,
  needsDescendantNarrowConfirmation,
  remainingCompaniesForNarrowing,
} from './CompanyModels.tsx'

function makeCompany(id: string, name: string, parentId: string | null = null): OrgCompany {
  return {
    id,
    name,
    parentId,
    sortOrder: 0,
    userCount: 0,
    departments: [],
    grantedModelIds: [],
    createdAt: 0,
    updatedAt: 0,
  }
}

function makeModel(overrides: Partial<Model> & { id: string }): Model {
  return {
    displayName: null,
    description: '',
    upstreamBaseUrl: 'http://127.0.0.1:8000/v1',
    upstreamModel: overrides.id,
    contextLength: 128_000,
    maxOutputTokens: null,
    capabilities: { tools: true, image: false, reasoning: false },
    status: 'online',
    visibility: 'all',
    grants: [],
    grantedCompanies: [],
    hasUpstreamApiKey: true,
    upstreamKeyLast4: '1234',
    updatedAt: 0,
    ...overrides,
  }
}

describe('CompanyModels helpers', () => {
  const root = makeCompany('c-root', '航宇集团', null)
  const subA = makeCompany('c-sub-a', '航宇子公司A', 'c-root')
  const subB = makeCompany('c-sub-b', '航宇子公司B', 'c-root')
  const companies = [root, subA, subB]

  const allModel = makeModel({ id: 'm-all', visibility: 'all' })
  const scopedA = makeModel({ id: 'm-scoped-a', visibility: 'companies', grants: ['c-sub-a'] })
  const scopedBoth = makeModel({ id: 'm-scoped-both', visibility: 'companies', grants: ['c-sub-a', 'c-sub-b'] })
  const offlineAll = makeModel({ id: 'm-offline', visibility: 'all', status: 'offline' })
  const models = [allModel, scopedA, scopedBoth, offlineAll]

  it('computes effective visibility and online availability for a company', () => {
    expect(grantedTo(allModel, 'c-sub-a')).toBe(true)
    expect(grantedTo(scopedA, 'c-sub-a')).toBe(true)
    expect(grantedTo(scopedA, 'c-sub-b')).toBe(false)
    expect(availableModels(models, 'c-sub-a').map((m: Model) => m.id)).toEqual(['m-all', 'm-scoped-a', 'm-scoped-both'])
    expect(availableModels(models, 'c-sub-b').map((m: Model) => m.id)).toEqual(['m-all', 'm-scoped-both'])
  })

  it('tracks draft states including narrowing an all-visibility model', () => {
    const granted = new Set(['m-scoped-a'])
    const narrowed = new Set(['m-all'])
    expect(effectiveModelState(allModel, granted, narrowed)).toBe('narrowing')
    expect(isEnabledInDraft(allModel, granted, narrowed)).toBe(false)
    expect(effectiveModelState(offlineAll, granted, narrowed)).toBe('all')
    expect(isEnabledInDraft(offlineAll, granted, narrowed)).toBe(true)
    expect(effectiveModelState(scopedA, granted, narrowed)).toBe('granted')
    expect(isEnabledInDraft(scopedA, granted, narrowed)).toBe(true)
    expect(effectiveModelState(scopedBoth, granted, narrowed)).toBe('ungranted')
    expect(isEnabledInDraft(scopedBoth, granted, narrowed)).toBe(false)
  })

  it('computes remaining companies when narrowing an all-visibility model with or without descendants', () => {
    expect(remainingCompaniesForNarrowing(companies, ['c-sub-a']).map((c: OrgCompany) => c.id)).toEqual(['c-root', 'c-sub-b'])
    expect(remainingCompaniesForNarrowing(companies, ['c-root', 'c-sub-a', 'c-sub-b'])).toEqual([])
    expect(remainingCompaniesForNarrowing([root], ['c-root'])).toEqual([])
  })

  it('detects orphaned scoped models across single company and descendant branch targets', () => {
    // Removing c-sub-a from scopedA leaves it with no grants; scopedBoth still has c-sub-b.
    expect(findOrphanedModels(models, ['c-sub-a'], new Set()).map((m: Model) => m.id)).toEqual(['m-scoped-a'])
    // Removing the whole branch [c-root, c-sub-a, c-sub-b] leaves both scopedA and scopedBoth orphaned.
    expect(findOrphanedModels(models, ['c-root', 'c-sub-a', 'c-sub-b'], new Set()).map((m: Model) => m.id)).toEqual([
      'm-scoped-a',
      'm-scoped-both',
    ])
    // Keeping scopedA granted prevents it from being orphaned.
    expect(findOrphanedModels(models, ['c-sub-a'], new Set(['m-scoped-a']))).toEqual([])
  })

  it('detects dirty state for narrowing, single-company edits, and descendant synchronization', () => {
    // Unchanged for c-sub-a alone.
    expect(hasCompanyModelChanges(models, ['c-sub-a'], new Set(['m-scoped-a', 'm-scoped-both']), new Set())).toBe(false)
    // Narrowing an all-visibility model makes the draft dirty even when scoped grants are unchanged.
    expect(hasCompanyModelChanges(models, ['c-sub-a'], new Set(['m-scoped-a', 'm-scoped-both']), new Set(['m-all']))).toBe(true)
    // Propagating c-root's empty scoped grants to its descendants is dirty because c-sub-a / c-sub-b currently have grants.
    expect(hasCompanyModelChanges(models, ['c-root'], new Set(), new Set())).toBe(false)
    expect(hasCompanyModelChanges(models, ['c-root', 'c-sub-a', 'c-sub-b'], new Set(), new Set())).toBe(true)
  })

  it('B2: preserves freshly granted initial models when models snapshot has not yet reloaded', () => {
    // New company `c-new` is absent from stale `models` grants, yet initialGrantedIds carries its newly written grants.
    const initial = computeInitialGrantedIds(models, 'c-new', ['m-scoped-a', 'm-all', 'non-existent'])
    expect([...initial]).toEqual(['m-scoped-a'])
    // Against this baseline, opening the drawer is clean (not dirty) and will not silently clear `m-scoped-a`.
    expect(hasCompanyModelChanges(models, ['c-new'], initial, new Set(), 'c-new', initial)).toBe(false)
    // Toggling another scoped model marks the draft dirty relative to the baseline.
    expect(hasCompanyModelChanges(models, ['c-new'], new Set(['m-scoped-a', 'm-scoped-both']), new Set(), 'c-new', initial)).toBe(true)
  })

  it('B3: dynamically updates narrowing scope labels and requires confirmation when descendants are included', () => {
    expect(excludedScopeLabel('航宇集团', false, 2)).toBe('航宇集团')
    expect(excludedScopeLabel('航宇集团', true, 2)).toBe('航宇集团 及 2 家下属单位')
    expect(excludedScopeLabel('航宇集团', true, 0)).toBe('航宇集团')

    expect(narrowingTagText(false, 2)).toBe('将排除本单位')
    expect(narrowingTagText(true, 2)).toBe('将排除本单位及 2 家下属单位')
    expect(narrowingTagText(true, 0)).toBe('将排除本单位')

    expect(needsDescendantNarrowConfirmation(false, 2, 1)).toBe(false)
    expect(needsDescendantNarrowConfirmation(true, 0, 1)).toBe(false)
    expect(needsDescendantNarrowConfirmation(true, 2, 0)).toBe(false)
    expect(needsDescendantNarrowConfirmation(true, 2, 1)).toBe(true)
  })

  it('B4: tracks partial mutations when multi-step save fails mid-flight', async () => {
    const patchModel = vi.fn(async (id: string) => {
      if (id === 'm-all-2') throw new Error('network timeout')
    })
    const putCompanyModels = vi.fn(async () => undefined)

    const partial = await executeCompanyModelSave({
      narrowedIds: ['m-all-1', 'm-all-2'],
      remainingCompanyIds: ['c-sub-b'],
      companyIdsToUpdate: ['c-sub-a'],
      nextScopedIds: ['m-scoped-a'],
      patchModel,
      putCompanyModels,
    })
    expect(partial.ok).toBe(false)
    expect(partial.mutated).toBe(true)
    expect(partial.succeededNarrowIds).toEqual(['m-all-1'])
    expect(putCompanyModels).not.toHaveBeenCalled()

    // Failing on the very first request reports mutated: false so UI knows nothing was written.
    const untouched = await executeCompanyModelSave({
      narrowedIds: ['m-all-2'],
      remainingCompanyIds: ['c-sub-b'],
      companyIdsToUpdate: ['c-sub-a'],
      nextScopedIds: ['m-scoped-a'],
      patchModel,
      putCompanyModels,
    })
    expect(untouched.ok).toBe(false)
    expect(untouched.mutated).toBe(false)
    expect(untouched.succeededNarrowIds).toEqual([])
  })
})
