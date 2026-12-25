/**
 * Lightweight DOM attributes used by the Chromium 108 anchor-positioning fallback
 * in `apps/web/src/chromium108-polyfills.ts`.
 *
 * Chromium 108 drops CSS `anchor-name` / `position-anchor` declarations, so
 * anchor-positioned overlays mirror those identities onto `data-c108-*`
 * attributes. Modern browsers ignore these attributes with zero runtime cost.
 */

export interface C108AnchorAttributes {
  readonly 'data-c108-anchor'?: string
}

export interface C108TargetAttributes {
  readonly 'data-c108-anchor-target'?: string
  readonly 'data-c108-placement'?: string
}

/** Return the `data-c108-anchor` attribute for an anchor element. */
export function c108AnchorProps(name: string | undefined): C108AnchorAttributes {
  return name === undefined ? {} : { 'data-c108-anchor': name }
}

/** Return `data-c108-anchor-target` and optional preferred placement for a floating layer. */
export function c108TargetProps(name: string | undefined, placement?: string): C108TargetAttributes {
  if (name === undefined) return {}
  return placement === undefined
    ? { 'data-c108-anchor-target': name }
    : { 'data-c108-anchor-target': name, 'data-c108-placement': placement }
}

/**
 * Imperatively attach `data-c108-anchor` to an external anchor element and
 * return a cleanup callback that restores its previous attribute state.
 */
export function syncC108AnchorAttr(element: HTMLElement | null, name: string): () => void {
  if (element === null) return () => {}
  const previous = element.getAttribute('data-c108-anchor')
  element.setAttribute('data-c108-anchor', name)
  return () => {
    if (previous === null) element.removeAttribute('data-c108-anchor')
    else element.setAttribute('data-c108-anchor', previous)
  }
}
