// @vitest-environment jsdom
/** Report collection is explicit, bounded by the mounted page and previewed before export. */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { allowAllAccess, contextMenuHook, responsiveHooks, themeHooks } from '@deepseek-ai/dsh-client-test-runtime'
import type {} from '../src/client/index.ts'
import { IntranetSection } from '../src/client/IntranetSection.tsx'
import type { IntranetSectionProps } from '../src/client/IntranetSection.tsx'
import { en } from '../src/client/locales.ts'
import type { IntranetSettingsKey } from '../src/client/locales.ts'

type Result = Awaited<ReturnType<IntranetSectionProps['collect']>>
const result: Result = { ok: true, value: {
  version: 1, generatedAt: '2026-10-23T00:00:00.000Z',
  environment: { platform: 'linux', architecture: 'arm64', osRelease: '6.6.0', nodeVersion: '24.0.0', glibcVersion: '2.35' },
  network: {
    httpProxyConfigured: false, httpsProxyConfigured: true, allProxyConfigured: false,
    noProxyConfigured: true, extraCaConfigured: true,
  },
  sandbox: { backend: 'bwrap' },
  gateway: { diagnosis: 'available', modelCount: 2, httpStatus: null },
} }

const unusedHook = (): never => { throw new Error('unused standard hook') }
const props = {
  t: ((key: string) => en[key as IntranetSettingsKey] ?? key) as IntranetSectionProps['t'],
  useSessions: unusedHook, useSessionStatus: unusedHook, usePanelInfo: unusedHook,
  useSessionRetainInfo: unusedHook, useResource: unusedHook, useWorkspaces: unusedHook,
  useContextMenu: contextMenuHook(),
  ...responsiveHooks(),
  ...themeHooks(),
  close: unusedHook, ...allowAllAccess,
}

const createObjectURL = vi.fn(() => 'blob:diagnostics-report')
const revokeObjectURL = vi.fn()

beforeEach(() => {
  createObjectURL.mockClear()
  revokeObjectURL.mockClear()
  vi.stubGlobal('URL', class extends URL {
    static override createObjectURL = createObjectURL
    static override revokeObjectURL = revokeObjectURL
  })
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('collects only after a click and exposes the same report in preview and JSON export', async () => {
  const collect = vi.fn<IntranetSectionProps['collect']>().mockResolvedValue(result)
  const view = render(<IntranetSection {...props} collect={collect} />)
  expect(collect).not.toHaveBeenCalled()
  expect(screen.queryByRole('link', { name: en.export })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: en.local }))
  await waitFor(() => { expect(screen.getByRole('link', { name: en.export }).getAttribute('href')).toBe('blob:diagnostics-report') })
  expect(collect.mock.calls[0]?.[0]).toBe(false)
  expect(screen.getByText('arm64')).toBeTruthy()
  expect(screen.getByText(en.sandbox)).toBeTruthy()
  expect(screen.getByText(en.sandboxBackend)).toBeTruthy()
  expect(screen.getByText(en['sandboxBackend.bwrap'])).toBeTruthy()
  expect(screen.queryByText(en.sandboxUnavailableWarning)).toBeNull()
  expect(screen.getByText(en['diagnosis.available'])).toBeTruthy()
  expect(screen.getByText(/"modelCount": 2/)).toBeTruthy()
  expect(screen.getByText(/"backend": "bwrap"/)).toBeTruthy()
  expect(screen.getByRole('link', { name: en.export }).getAttribute('download')).toBe('intranet-diagnostics.json')
  fireEvent.click(screen.getByRole('button', { name: en.probe }))
  await waitFor(() => { expect(collect).toHaveBeenCalledTimes(2) })
  expect(collect.mock.calls[1]?.[0]).toBe(true)
  await waitFor(() => { expect(screen.getByRole('button', { name: en.probe }).hasAttribute('disabled')).toBe(false) })
  view.unmount()
  expect(revokeObjectURL).toHaveBeenCalledWith('blob:diagnostics-report')
})

it('cancels an outstanding probe on unmount without creating a report download', async () => {
  const pending = Promise.withResolvers<Result>()
  const collect = vi.fn<IntranetSectionProps['collect']>().mockReturnValue(pending.promise)
  const view = render(<IntranetSection {...props} collect={collect} />)
  fireEvent.click(screen.getByRole('button', { name: en.probe }))
  expect(screen.getByRole('button', { name: en.local }).hasAttribute('disabled')).toBe(true)
  const signal = collect.mock.calls[0]?.[1]
  view.unmount()
  expect(signal?.aborted).toBe(true)
  await act(async () => { pending.resolve(result); await pending.promise })
  expect(createObjectURL).not.toHaveBeenCalled()
})

it('allows retry after cancellation and suppresses raw transport errors', async () => {
  const pending = Promise.withResolvers<Result>()
  const collect = vi.fn<IntranetSectionProps['collect']>().mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error('secret proxy URL'))
  render(<IntranetSection {...props} collect={collect} />)
  fireEvent.click(screen.getByRole('button', { name: en.probe }))
  fireEvent.click(screen.getByRole('button', { name: en.cancel }))
  expect(collect.mock.calls[0]?.[1]?.aborted).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: en.probe }))
  await screen.findByRole('alert')
  expect(screen.getByRole('alert').textContent).toBe(en.error)
  expect(screen.queryByText('secret proxy URL')).toBeNull()
  await act(async () => { pending.resolve(result); await pending.promise })
  expect(screen.queryByRole('link', { name: en.export })).toBeNull()
})

it('reports a failed report result through the alert', async () => {
  const collect = vi.fn<IntranetSectionProps['collect']>().mockResolvedValue({
    ok: false, error: { code: 'gateway/internal', message: 'unavailable' },
  } as Result)
  render(<IntranetSection {...props} collect={collect} />)
  fireEvent.click(screen.getByRole('button', { name: en.local }))
  expect((await screen.findByRole('alert')).textContent).toBe(en.error)
  expect(screen.queryByRole('link', { name: en.export })).toBeNull()
})

it('labels a preview truncated beyond the JSON preview cap', async () => {
  const large: Result = {
    ok: true,
    value: { ...result.value, environment: { ...result.value.environment, osRelease: 'x'.repeat(21_000) } },
  }
  const collect = vi.fn<IntranetSectionProps['collect']>().mockResolvedValue(large)
  render(<IntranetSection {...props} collect={collect} />)
  fireEvent.click(screen.getByRole('button', { name: en.local }))
  await waitFor(() => { expect(screen.getByRole('link', { name: en.export })).toBeTruthy() })
  expect(screen.getByText(new RegExp(en.truncated))).toBeTruthy()
})

it.each([
  ['landlock', en['sandboxBackend.landlock'], false],
  ['seatbelt', en['sandboxBackend.seatbelt'], false],
  ['windows-acl', en['sandboxBackend.windows-acl'], false],
  ['custom', en['sandboxBackend.custom'], false],
  ['not-configured', en['sandboxBackend.not-configured'], false],
  ['unavailable', en['sandboxBackend.unavailable'], true],
] as const)('renders the sandbox card for %s backend (T52)', async (backend, expectedLabel, expectsWarning) => {
  const reportResult: Result = {
    ok: true,
    value: {
      ...result.value,
      sandbox: { backend },
      gateway: { diagnosis: 'connection', modelCount: null, httpStatus: null },
    },
  }
  const collect = vi.fn<IntranetSectionProps['collect']>().mockResolvedValue(reportResult)
  render(<IntranetSection {...props} collect={collect} />)
  fireEvent.click(screen.getByRole('button', { name: en.probe }))
  const sandboxHeading = await screen.findByRole('heading', { name: en.sandbox })
  const sandboxCard = sandboxHeading.parentElement
  if (sandboxCard === null) throw new Error('missing sandbox card')
  const sandboxScope = within(sandboxCard)
  expect(sandboxScope.getByText(en.sandboxBackend)).toBeTruthy()
  expect(sandboxScope.getByText(expectedLabel)).toBeTruthy()
  expect(screen.getByText(en['diagnosis.connection'])).toBeTruthy()
  if (expectsWarning) {
    expect(sandboxScope.getByText(en.sandboxUnavailableWarning)).toBeTruthy()
  } else {
    expect(sandboxScope.queryByText(en.sandboxUnavailableWarning)).toBeNull()
  }
})
