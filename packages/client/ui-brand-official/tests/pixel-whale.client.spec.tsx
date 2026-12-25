// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { themeHooks } from '@deepseek-ai/dsh-client-test-runtime'
import { PixelWhale } from '../src/client/home-whale/PixelWhale.tsx'

const light = themeHooks()

afterEach(() => {
  cleanup()
  document.body.replaceChildren()
})

describe('pixel whale frame layer', () => {
  it('passes children through without rendering a canvas when hero is active', () => {
    const view = render(<PixelWhale {...light} hero><p>content</p></PixelWhale>)
    expect(view.container.querySelector('canvas')).toBeNull()
    expect(view.container.querySelector('[data-home-whale]')).toBeNull()
    expect(view.getByText('content').textContent).toBe('content')
    view.rerender(<PixelWhale {...light} hero><p>updated</p></PixelWhale>)
    expect(view.container.querySelector('canvas')).toBeNull()
    expect(view.getByText('updated').textContent).toBe('updated')
    view.unmount()
  })

  it('passes children through identically outside the blank home', () => {
    const view = render(<PixelWhale {...light} hero={false}><p>content</p></PixelWhale>)
    expect(view.container.querySelector('canvas')).toBeNull()
    expect(view.getByText('content').textContent).toBe('content')
  })

  it('ignores clicks without throwing or creating decorative markup', () => {
    const view = render(
      <PixelWhale {...light} hero>
        <section data-testid="blank">
          <button type="button">control</button>
          <div data-composer-card=""><span>card</span></div>
        </section>
      </PixelWhale>,
    )
    expect(() => {
      fireEvent.click(view.getByText('control'))
      fireEvent.click(view.getByText('card'))
      fireEvent.click(view.getByTestId('blank'), { button: 2 })
      fireEvent.click(view.getByTestId('blank'))
    }).not.toThrow()
    expect(view.container.querySelector('canvas')).toBeNull()
  })

  it('does not throw when clicking selected text or when selection is absent', () => {
    const view = render(<PixelWhale {...light} hero><p data-testid="text">selectable headline</p></PixelWhale>)
    const text = view.getByTestId('text')
    const selection = window.getSelection()!
    selection.selectAllChildren(text)
    expect(() => fireEvent.click(text)).not.toThrow()
    selection.removeAllRanges()
    expect(() => fireEvent.click(text)).not.toThrow()
    expect(view.container.querySelector('canvas')).toBeNull()
  })

  it('remains inert across theme scheme changes', () => {
    const view = render(<PixelWhale {...light} hero><p>content</p></PixelWhale>)
    view.rerender(<PixelWhale {...themeHooks({ colorScheme: 'dark' })} hero><p>content</p></PixelWhale>)
    view.rerender(<PixelWhale {...light} hero><p>updated</p></PixelWhale>)
    expect(view.container.querySelector('canvas')).toBeNull()
    expect(view.getByText('updated').textContent).toBe('updated')
  })
})
