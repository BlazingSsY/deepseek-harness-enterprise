// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { BundleDetailSection, type BundleDetailSectionProps } from '../src/client/BundleDetailSection.tsx'
import { bundleDetailKey, type BundleDetailsState } from '../src/client/detail-store.ts'

afterEach(cleanup)

const LABELS: Record<string, string> = {
  detailTitle: 'Details',
  detailLoading: 'Loading',
  retry: 'Retry',
  copy: 'Copy',
  copied: 'Copied',
  'codeBlock.title': 'Code block',
  'codeBlock.wrap': 'Wrap',
  'codeBlock.unwrap': 'Unwrap',
  detailFootnotes: 'Footnotes',
}

const t: BundleDetailSectionProps['t'] = (key: string) => LABELS[key] ?? key

it('blocks external images at render time when blockExternalImages is true while keeping relative and data images', () => {
  const key = bundleDetailKey('dsh-demo', '1.0.0', 'en')
  const markdown = [
    '![ext](https://attacker.example/beacon.png)',
    '![local](img/shot.png)',
    '![inline](data:image/png;base64,AA==)',
  ].join('\n')
  const details: BundleDetailsState = {
    [key]: { status: 'ready', detail: { status: 'found', origin: 'readme', path: 'README.md', markdown } },
  }
  const view = render(
    <BundleDetailSection
      name="dsh-demo"
      version="1.0.0"
      fromNpm={false}
      language="en"
      details={details}
      t={t}
      load={vi.fn()}
      retry={vi.fn()}
      image={(name, document, destination) =>
        `https://dsh.example/api/plugin-manager/detail-file?bundle=${name}&document=${document}&path=${destination}`}
      blockExternalImages
    />,
  )
  const srcs = Array.from(view.container.querySelectorAll('img')).map(img => img.getAttribute('src') ?? '')
  expect(srcs.filter(src => src.includes('attacker.example'))).toEqual([])
  expect(srcs).toContain('https://dsh.example/api/plugin-manager/detail-file?bundle=dsh-demo&document=README.md&path=img/shot.png')
  expect(srcs).toContain('data:image/png;base64,AA==')
  expect(view.container.textContent).toContain('ext')
})
