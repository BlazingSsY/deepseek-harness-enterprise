import type { ReactNode } from 'react'
import { api, type OrgCompany } from './api.ts'

/**
 * Organization tree helpers. The hierarchy is shown only through tree indentation:
 * nodes carry the company's own name and never a level or tier label.
 */
export interface CompanyNode {
  key: string
  value: string
  title: ReactNode
  /** Plain company name, used for searching and accessible labels. */
  name: string
  children: CompanyNode[]
}

export function loadOrgTree(signal?: AbortSignal): Promise<OrgCompany[]> {
  return api<{ companies: OrgCompany[] }>('/org/tree', signal === undefined ? {} : { signal }).then(body => body.companies)
}

export function companyPath(id: string, action = ''): string {
  return `/companies/${encodeURIComponent(id)}${action}`
}

function bySortThenName(a: OrgCompany, b: OrgCompany): number {
  return a.sortOrder - b.sortOrder || a.name.localeCompare(b.name, 'zh-CN')
}

/** Children of every company keyed by parent ID, with roots under `''`. */
export function childrenIndex(companies: readonly OrgCompany[]): Map<string, OrgCompany[]> {
  const known = new Set(companies.map(company => company.id))
  const index = new Map<string, OrgCompany[]>()
  for (const company of companies) {
    // A parent outside the loaded set is treated as a root so no company disappears.
    const parent = company.parentId !== null && known.has(company.parentId) ? company.parentId : ''
    const list = index.get(parent) ?? []
    list.push(company)
    index.set(parent, list)
  }
  for (const list of index.values()) list.sort(bySortThenName)
  return index
}

/**
 * Build Ant Design `Tree` / `TreeSelect` data.
 * @param render - Optional node title renderer; defaults to the company name alone.
 */
export function buildCompanyTree(
  companies: readonly OrgCompany[],
  render: (company: OrgCompany) => ReactNode = company => company.name,
): CompanyNode[] {
  const index = childrenIndex(companies)
  const seen = new Set<string>()
  const build = (parent: string): CompanyNode[] => (index.get(parent) ?? []).flatMap((company) => {
    if (seen.has(company.id)) return []
    seen.add(company.id)
    return [{ key: company.id, value: company.id, title: render(company), name: company.name, children: build(company.id) }]
  })
  return build('')
}

/** IDs of a company and all of its descendants. */
export function withDescendants(companies: readonly OrgCompany[], id: string): string[] {
  const index = childrenIndex(companies)
  const result: string[] = []
  const stack = [id]
  const seen = new Set<string>()
  while (stack.length > 0) {
    const current = stack.pop() ?? ''
    if (seen.has(current)) continue
    seen.add(current)
    result.push(current)
    for (const child of index.get(current) ?? []) stack.push(child.id)
  }
  return result
}

/** Keep nodes whose name matches, plus the ancestors needed to reach them. */
export function filterTree(nodes: readonly CompanyNode[], text: string): CompanyNode[] {
  const needle = text.trim().toLowerCase()
  if (needle === '') return [...nodes]
  return nodes.flatMap((node) => {
    const children = filterTree(node.children, needle)
    return node.name.toLowerCase().includes(needle) || children.length > 0 ? [{ ...node, children }] : []
  })
}

export function allKeys(nodes: readonly CompanyNode[]): string[] {
  return nodes.flatMap(node => [node.key, ...allKeys(node.children)])
}
