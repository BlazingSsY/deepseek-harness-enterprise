/** Sidebar shell style contracts shared with its slot-owned controls. */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const css = readFileSync(fileURLToPath(new URL('../src/client/SidebarRoot.module.css', import.meta.url)), 'utf8')

/**
 * Declarations of one exact selector, keyed by property.
 * @param selector - exact selector text.
 * @returns the normalized declarations, or undefined when absent.
 */
function declarations(selector: string): Map<string, string> | undefined {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, ' ')
  for (const [, selectorList = '', body = ''] of withoutComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selectorList.split(',').map(value => value.trim()).includes(selector)) continue
    const found = new Map<string, string>()
    for (const part of body.split(';')) {
      const colon = part.indexOf(':')
      if (colon === -1) continue
      found.set(part.slice(0, colon).trim(), part.slice(colon + 1).trim().replace(/\s+/g, ' '))
    }
    return found
  }
  return undefined
}

describe('SidebarRoot.module.css', () => {
  it('uses a compact expanded navigation gap without shrinking the collapsed rail spacing', () => {
    expect(declarations('.panelList')?.get('gap')).toBe('2px')
    expect(declarations('.collapsed .panelList')?.get('gap')).toBe('12px')
  })

  it('shares and cancels the wide shell trailing padding structurally', () => {
    const root = declarations('.root')
    expect(root?.get('--dsh-sidebar-inline-padding')).toBe('8px')
    expect(root?.get('--dsh-sidebar-row-padding')).toBe('12px')
    expect(root?.get('--dsh-sidebar-label-gap')).toBe('6px')
    expect(root?.get('--dsh-sidebar-paint-inset')).toBe('3px')
    expect(root?.get('padding')).toBe('6px var(--dsh-sidebar-inline-padding)')
    expect(declarations('.regionArea')?.get('margin-left')).toBe('-4px')
    expect(declarations('.regionArea')?.get('padding-left')).toBe('4px')
    expect(declarations('.regionArea')?.get('margin-right')).toBe(
      'calc(-1 * var(--dsh-sidebar-inline-padding))',
    )
    expect(declarations('.collapsed .regionArea')?.get('margin-left')).toBe('0')
    expect(declarations('.collapsed .regionArea')?.get('padding-left')).toBe('0')
    expect(declarations('.collapsed .regionArea')?.get('margin-right')).toBe('0')
  })

  it('keeps the reviewed expanded spacing separate from rail and caption controls', () => {
    expect(declarations('.logoRow')?.get('padding')).toBe('8px 0 8px 4px')
    expect(declarations('.logoRow')?.get('gap')).toBe('4px')
    expect(declarations('.logoRow')?.get('margin-bottom')).toBe('0')
    expect(declarations('.newSession')?.get('margin')).toBe('0 calc(var(--dsh-sidebar-paint-inset) + 1px) 10px')
    expect(declarations('.newSessionContent')?.get('justify-content')).toBe('center')
    expect(declarations(":global(html[data-platform='darwin']:not([data-fullscreen])) .root:not(.collapsed) > .topStrip > .toggle")?.get('transform')).toBe('translateX(4px)')
    expect(css).not.toContain(':not(.fading)')
    expect(declarations(':global([data-windows-titlebar]) .root:not(.collapsed) .newSession')?.has('margin-left')).toBe(false)
    expect(declarations('.topStrip')?.get('height')).toBe('52px')
    expect(declarations('.root.collapsed')?.get('padding')).toBe('18px 10px 6px')
  })

  it('moves the four upper controls while the settings seat only fades', () => {
    const animation = 'rail-in 150ms var(--ds-ease-in-out) backwards'
    for (const selector of [
      '.railIn .iconButton',
      '.railIn .newSession',
      '.railIn .regionArea',
    ]) {
      expect(declarations(selector)?.get('animation')).toBe(animation)
    }
    expect(declarations('.railIn .footArea')?.get('animation')).toBe(
      'rail-fade-in 150ms var(--ds-ease-in-out) backwards',
    )
    expect(css).toMatch(
      /@keyframes rail-in\s*\{\s*from\s*\{\s*opacity: 0;\s*transform: translateX\(49px\);\s*}\s*}/,
    )
    expect(css).toMatch(/@keyframes rail-fade-in\s*\{\s*from\s*\{\s*opacity: 0;\s*}\s*}/)
  })

  it('gives shell rail controls the same base anchor for their shared translation', () => {
    expect(declarations('.collapsed .logoRow')?.get('justify-content')).toBe('flex-start')
    expect(declarations('.collapsed .newSession')?.get('align-self')).toBe('flex-start')
    expect(declarations('.collapsed .newSession')?.get('width')).toBe('36px')
  })

  it('lays the brand out as one centered [logo] | [title] row', () => {
    const identity = declarations('.brandIdentity')
    expect(identity?.get('display')).toBe('inline-flex')
    expect(identity?.get('flex')).toBe('1')
    expect(identity?.get('align-items')).toBe('center')
    // The divider's own margins carry the spacing.
    expect(identity?.get('gap')).toBe('0')
    expect(identity?.get('height')).toBe('28px')
    expect(identity?.get('min-width')).toBe('0')
    const divider = declarations('.brandDivider')
    expect(divider?.get('width')).toBe('1px')
    expect(divider?.get('height')).toBe('13px')
    expect(divider?.get('margin')).toBe('0 6px')
    expect(divider?.get('flex-shrink')).toBe('0')
    expect(divider?.get('background')).toBe('var(--dsw-alias-border-l2)')
    // LGO-06: the brand is an inline-size container that keeps its height.
    const brand = declarations('.brand')
    expect(brand?.get('container-type')).toBe('inline-size')
    expect(brand?.get('flex')).toBe('1')
    expect(brand?.get('min-width')).toBe('0')
    expect(brand?.get('min-height')).toBe('28px')
    const name = declarations('.brandName')
    // Absolute px bounds: root rem scaling cannot inflate the title.
    expect(name?.get('font-size')).toBe('clamp(11px, 5.2cqi, 12.5px)')
    expect(name?.get('font-weight')).toBe('500')
    expect(name?.get('line-height')).toBe('18px')
    expect(name?.get('letter-spacing')).toBe('0')
    expect(name?.get('white-space')).toBe('nowrap')
    expect(name?.get('flex')).toBe('1')
    expect(name?.get('min-width')).toBe('0')
    expect(name?.get('text-align')).toBe('center')
    // Long/localized titles fall back to an ellipsis without overflowing.
    expect(name?.get('overflow')).toBe('hidden')
    expect(name?.get('text-overflow')).toBe('ellipsis')
    expect(name?.get('color')).toBe('color-mix(in srgb, #0080cc 35%, var(--dsw-alias-label-primary-bluish))')
    expect(declarations(':global(body[data-ds-dark-theme]) .brandName')?.get('color')).toBe('var(--dsw-alias-label-primary-bluish)')
    // The build-version pill and stacked local-build layout are gone.
    for (const selector of ['.buildVersion', '.localBuildBrand', '.localBuildTitle', '.copyVersion']) {
      expect(declarations(selector)).toBeUndefined()
    }
    // The mark artwork keeps its aspect ratio inside its box.
    expect(declarations('.markImage')?.get('object-fit')).toBe('contain')
    expect(declarations('.markImage')?.get('display')).toBe('block')
  })
})
