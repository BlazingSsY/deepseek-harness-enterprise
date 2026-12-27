// @vitest-environment jsdom
import { cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { DetailDocument, detailDocumentState, useDetailDocumentLabels, type DetailDocumentCopy, type DetailDocumentLabels } from '../src/client/DetailDocument.tsx'

afterEach(cleanup)

const LABELS: DetailDocumentLabels = {
  title: 'Details', loading: 'Reading details', retry: 'Retry',
  markdown: { code: { copyLabel: 'Copy', copiedLabel: 'Copied' }, footnotes: 'Footnotes' },
}

it('shows a placeholder, the document with resolved images, or a failure with a retry, and nothing without a document', () => {
  const onRetry = vi.fn()
  const view = render(<DetailDocument state={{ status: 'loading' }} labels={LABELS} onRetry={onRetry} />)
  // The section has no heading of its own; its title names the document region.
  expect(screen.queryByRole('heading', { name: 'Details' })).toBeNull()
  expect(screen.getByRole('status', { name: 'Reading details' })).toBeTruthy()
  view.rerender(<DetailDocument state={{ status: 'found', markdown: '# A\n\n![i](a.png) [doc](guide.md) <b>bold</b> kept\n\n<div align="center"><img src="x.png"></div>' }} labels={LABELS}
    images={{ resolve: value => `https://host.example/${value}` }} onRetry={onRetry} />)
  expect(screen.getByRole('heading', { name: 'A' })).toBeTruthy()
  // The document scrolls inside a keyboard-focusable region named by the section heading.
  const region = screen.getByRole('region', { name: 'Details' })
  expect(region.tabIndex).toBe(0)
  expect(region.contains(screen.getByRole('heading', { name: 'A' }))).toBe(true)
  expect(screen.getByRole('img', { name: 'i' }).getAttribute('src')).toBe('https://host.example/a.png')
  expect(screen.queryByRole('link', { name: 'doc' })).toBeNull()
  // Raw HTML renders nothing: neither markup nor its literal text.
  expect(view.container.textContent).not.toContain('<')
  expect(view.container.textContent).toContain('bold kept')
  expect(view.container.querySelector('div[align]')).toBeNull()
  view.rerender(<DetailDocument state={{ status: 'error', message: 'Could not read' }} labels={LABELS} onRetry={onRetry} />)
  expect(screen.getByRole('alert').textContent).toBe('Could not read')
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(onRetry).toHaveBeenCalledOnce()
  view.rerender(<DetailDocument state={{ status: 'none' }} labels={LABELS} onRetry={onRetry} />)
  expect(view.container.innerHTML).toBe('')
})

it('maps owner reads to shown states', () => {
  expect(detailDocumentState(undefined)).toEqual({ status: 'loading' })
  expect(detailDocumentState({ status: 'loading' })).toEqual({ status: 'loading' })
  expect(detailDocumentState({ status: 'ready', markdown: '# A' })).toEqual({ status: 'found', markdown: '# A' })
  expect(detailDocumentState({ status: 'ready', markdown: undefined })).toEqual({ status: 'none' })
  expect(detailDocumentState({ status: 'error', message: 'm' })).toEqual({ status: 'error', message: 'm' })
})

it('keeps label identity while the translated strings stay equal', () => {
  const copy: DetailDocumentCopy = {
    title: 'Details', loading: 'Reading', retry: 'Retry', copy: 'Copy', copied: 'Copied', codeBlock: 'Code', wrap: 'Wrap', unwrap: 'Unwrap', footnotes: 'Notes',
  }
  const { result, rerender } = renderHook((props: DetailDocumentCopy) => useDetailDocumentLabels(props), { initialProps: copy })
  const first = result.current
  expect(first).toEqual({
    title: 'Details', loading: 'Reading', retry: 'Retry',
    markdown: { code: { copyLabel: 'Copy', copiedLabel: 'Copied', toolbarLabels: { codeLabel: 'Code', wrapLabel: 'Wrap', unwrapLabel: 'Unwrap' } }, footnotes: 'Notes' },
  })
  rerender({ ...copy })
  expect(result.current).toBe(first)
  rerender({ ...copy, title: 'Detail' })
  expect(result.current.markdown).toBe(first.markdown)
})

it('physically blocks external images at render time when blockExternalImages is true while keeping relative and data images', () => {
  const markdown = [
    '![inline-ext](https://attacker.example/inline.png)',
    '![](https://attacker.example/no-alt.png)',
    '![proto](//attacker.example/proto.png)',
    '![backslash](https:\\\\attacker.example/slash.png)',
    '![ref-ext][ext-ref]',
    'See[^1].',
    '$$\n```\n$$\n![after-math](https://attacker.example/math.png)',
    '<img src="https://attacker.example/raw.png" alt="raw">',
    '![local](./assets/logo.png)',
    '![data](data:image/png;base64,iVBORw0KGgo=)',
    '',
    '[ext-ref]: https://attacker.example/ref.png',
    '[^1]: ![fn-ext](https://attacker.example/fn.png)',
  ].join('\n')
  const view = render(
    <DetailDocument
      state={{ status: 'found', markdown }}
      labels={LABELS}
      images={{ resolve: value => `https://dsh.example/api/plugin-market/detail-file?path=${encodeURIComponent(value)}` }}
      blockExternalImages
      onRetry={vi.fn()}
    />,
  )
  const imgs = Array.from(view.container.querySelectorAll('img'))
  const srcs = imgs.map(img => img.getAttribute('src') ?? '')
  expect(srcs.filter(src => src.includes('attacker.example'))).toEqual([])
  expect(srcs.some(src => src.startsWith('https://dsh.example/api/plugin-market/detail-file?'))).toBe(true)
  expect(srcs.some(src => src.startsWith('data:image/png;base64,'))).toBe(true)
  // Blocked images degrade to plain alt text (empty alt renders nothing).
  expect(view.container.textContent).toContain('inline-ext')
  expect(view.container.textContent).toContain('ref-ext')
  expect(view.container.textContent).toContain('fn-ext')
  expect(view.container.textContent).toContain('after-math')
})
