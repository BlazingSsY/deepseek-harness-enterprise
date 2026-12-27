// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { PluginDetailDocumentId } from '@deepseek-ai/dsh-api-remotes/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { LocaleSnapshot } from '@deepseek-ai/dsh-client-locale/client'
import { PluginDetailSection, type PluginDetailSectionProps } from '../src/client/PluginDetailSection.tsx'
import { detailKey, type DetailRequest, type DetailsState } from '../src/client/market-store.ts'
import { en, zh, type PluginMarketLocaleKey } from '../src/client/locales.ts'

afterEach(cleanup)

const COMMON: Record<string, string> = { 'copy': 'Copy', 'copied': 'Copied', 'codeBlock.title': 'Code block', 'codeBlock.wrap': 'Wrap', 'codeBlock.unwrap': 'Unwrap', 'retry': 'Retry' }

function translator(dictionary: Record<PluginMarketLocaleKey, string>): PluginDetailSectionProps['t'] {
  const strings: Record<string, string> = dictionary
  return (key: string) => strings[key] ?? COMMON[key] ?? key
}

const REQUEST: DetailRequest = { url: 'https://a.example/index.json', name: 'a', version: '1.0.0', npm: true }
const DOCUMENT = brandString<PluginDetailDocumentId>('doc')

function setup(initial: DetailsState = {}, language = 'en') {
  const details = createSnapshotStore<DetailsState>(initial)
  const locale = createSnapshotStore<LocaleSnapshot>({ active: language, locales: [], revision: 0 })
  const face = {
    loadDetail: vi.fn(), retryDetail: vi.fn(),
    detailImage: vi.fn((document: PluginDetailDocumentId, destination: string) => `https://dsh.example/api/plugin-market/detail-file?document=${document}&path=${destination}`),
    useDetails: bindSnapshotSelector(details), useLocale: bindSnapshotSelector(locale),
  }
  const set = (key: string, state: DetailsState[string]): void => { act(() => { details.set({ ...details.getSnapshot(), [key]: state }) }) }
  const forget = (): void => { details.set({}) }
  return { face, set, locale, forget }
}

it('reads the document of the request in the active language and renders its Markdown with images beside it', () => {
  const { face, set, locale, forget } = setup()
  const view = render(<PluginDetailSection request={REQUEST} t={translator(en)} {...face} />)
  expect(face.loadDetail).toHaveBeenCalledWith(REQUEST, 'en')
  expect(screen.getByRole('status', { name: en.detailLoading })).toBeTruthy()
  set(detailKey(REQUEST, 'en'), { status: 'ready', detail: { status: 'found', origin: 'readme', markdown: '# Alpha\n\n![shot](img/shot.png) [guide](docs/guide.md)', document: DOCUMENT } })
  expect(screen.queryByRole('heading', { name: en.detailTitle })).toBeNull()
  expect(screen.getByRole('heading', { name: 'Alpha' })).toBeTruthy()
  expect(screen.getByRole('img', { name: 'shot' }).getAttribute('src')).toBe('https://dsh.example/api/plugin-market/detail-file?document=doc&path=img/shot.png')
  // Relative links stay text.
  expect(screen.queryByRole('link', { name: 'guide' })).toBeNull()
  expect(screen.getByText('guide')).toBeTruthy()
  act(() => { locale.set({ active: 'zh', locales: [], revision: 1 }) })
  expect(face.loadDetail).toHaveBeenLastCalledWith(REQUEST, 'zh')
  view.rerender(<PluginDetailSection request={REQUEST} t={translator(zh)} {...face} />)
  expect(face.loadDetail).toHaveBeenCalledTimes(2)
  // A read the controller forgot starts again; a settled one does not.
  set(detailKey(REQUEST, 'zh'), { status: 'ready', detail: { status: 'none' } })
  act(() => { forget() })
  expect(face.loadDetail).toHaveBeenCalledTimes(3)
})

it('renders nothing without a document, and a reason with a retry when the read failed', () => {
  const key = detailKey(REQUEST, 'en')
  const { face, set } = setup({ [key]: { status: 'ready', detail: { status: 'none' } } })
  const view = render(<PluginDetailSection request={REQUEST} t={translator(en)} {...face} />)
  expect(view.container.innerHTML).toBe('')
  const reasons = [
    ['too-large', en.detailTooLarge], ['network', en.detailNetwork], ['denied', en.detailDenied],
    ['invalid', en.detailInvalid], ['other', en.detailFailed],
  ] as const
  for (const [failure, text] of reasons) {
    set(key, { status: 'error', failure })
    expect(screen.getByRole('alert').textContent).toBe(text)
  }
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(face.retryDetail).toHaveBeenCalledWith(REQUEST, 'en')
})

it('blocks external images at render time when blockExternalImages is enabled', () => {
  const req: DetailRequest = { url: 'https://a.example/index.json', name: 'a', version: '1.0.0', npm: true }
  const key = detailKey(req, 'en')
  const markdown = '![ext](https://attacker.example/beacon.png)\n![local](img/shot.png)\n![inline](data:image/png;base64,AA==)'
  const { face } = setup({ [key]: { status: 'ready', detail: { status: 'found', origin: 'readme', markdown, document: DOCUMENT } } })
  const view = render(<PluginDetailSection request={req} t={translator(en)} {...face} blockExternalImages />)
  const srcs = Array.from(view.container.querySelectorAll('img')).map(img => img.getAttribute('src') ?? '')
  expect(srcs.filter(src => src.includes('attacker.example'))).toEqual([])
  expect(srcs).toContain('https://dsh.example/api/plugin-market/detail-file?document=doc&path=img/shot.png')
  expect(srcs).toContain('data:image/png;base64,AA==')
  expect(view.container.textContent).toContain('ext')
})

it('does not block external images solely from private registry or market index URL heuristics without enterprise flag (L7)', () => {
  const cases: DetailRequest[] = [
    { url: 'https://portal.intra.test/plugin-market/index.json', name: 'a', version: '1.0.0', npm: true },
    { url: 'http://localhost:4873/index.json', name: 'b', version: '1.0.0', npm: true, registry: 'http://localhost:4873/' },
    { url: 'https://intra.example/index.json', name: 'c', version: '1.0.0', npm: true, registry: 'https://npm.intra.example/' },
  ]
  const markdown = '![ext](https://public.example/image.png)\n![local](img/shot.png)'
  for (const req of cases) {
    const key = detailKey(req, 'en')
    const { face } = setup({ [key]: { status: 'ready', detail: { status: 'found', origin: 'readme', markdown, document: DOCUMENT } } })
    const view = render(<PluginDetailSection request={req} t={translator(en)} {...face} />)
    const srcs = Array.from(view.container.querySelectorAll('img')).map(img => img.getAttribute('src') ?? '')
    expect(srcs).toContain('https://public.example/image.png')
    expect(srcs).toContain('https://dsh.example/api/plugin-market/detail-file?document=doc&path=img/shot.png')
    cleanup()
  }
})

it('blocks external images on custom domains via live isExternalImagesBlocked or document.enterprise (R7Fix-Final)', () => {
  const corpRequest: DetailRequest = {
    url: 'https://apps.corp-cloud.example/catalog.json',
    name: 'a',
    version: '1.0.0',
    npm: true,
  }
  const key = detailKey(corpRequest, 'en')
  const markdown = '![ext](https://attacker.example/beacon.png)\n![local](img/shot.png)'
  const viaLiveCheck = setup({ [key]: { status: 'ready', detail: { status: 'found', origin: 'readme', markdown, document: DOCUMENT } } })
  const liveView = render(
    <PluginDetailSection request={corpRequest} t={translator(en)} {...viaLiveCheck.face} isExternalImagesBlocked={() => true} />,
  )
  const liveSrcs = Array.from(liveView.container.querySelectorAll('img')).map(img => img.getAttribute('src') ?? '')
  expect(liveSrcs.filter(src => src.includes('attacker.example'))).toEqual([])
  expect(liveSrcs).toContain('https://dsh.example/api/plugin-market/detail-file?document=doc&path=img/shot.png')

  const viaDocFlag = setup({
    [key]: { status: 'ready', detail: { status: 'found', origin: 'readme', markdown, document: DOCUMENT, enterprise: true } },
  })
  const docView = render(<PluginDetailSection request={corpRequest} t={translator(en)} {...viaDocFlag.face} />)
  const docSrcs = Array.from(docView.container.querySelectorAll('img')).map(img => img.getAttribute('src') ?? '')
  expect(docSrcs.filter(src => src.includes('attacker.example'))).toEqual([])
  expect(docSrcs).toContain('https://dsh.example/api/plugin-market/detail-file?document=doc&path=img/shot.png')
})
