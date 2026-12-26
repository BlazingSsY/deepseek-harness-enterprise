/**
 * Lightweight DOM attributes used by the Chromium 108 anchor-positioning fallback
 * in `apps/web/src/chromium108-polyfills.ts`.
 *
 * Chromium 108 drops CSS `anchor-name` / `position-anchor` declarations, so
 * anchor-positioned overlays mirror those identities onto `data-c108-*`
 * attributes. Modern browsers ignore these attributes with zero runtime cost.
 */

/** Data attributes placed on an anchor element for Chromium 108 fallback positioning. */
export interface C108AnchorAttributes {
  readonly 'data-c108-anchor'?: string
}

/** Data attributes placed on a floating target element for Chromium 108 fallback positioning. */
export interface C108TargetAttributes {
  readonly 'data-c108-anchor-target'?: string
  readonly 'data-c108-placement'?: string
}

/**
 * Return the `data-c108-anchor` attribute for an anchor element.
 * @param name - anchor identifier shared with the target element, or `undefined` to omit the attribute.
 * @returns attribute props containing `data-c108-anchor` when `name` is defined.
 */
export function c108AnchorProps(name: string | undefined): C108AnchorAttributes {
  return name === undefined ? {} : { 'data-c108-anchor': name }
}

/**
 * Return `data-c108-anchor-target` and optional preferred placement for a floating layer.
 * @param name - anchor identifier to track, or `undefined` to omit the attributes.
 * @param placement - optional preferred placement token for the fallback positioner.
 * @returns target attribute props when `name` is defined.
 */
export function c108TargetProps(name: string | undefined, placement?: string): C108TargetAttributes {
  if (name === undefined) return {}
  return placement === undefined
    ? { 'data-c108-anchor-target': name }
    : { 'data-c108-anchor-target': name, 'data-c108-placement': placement }
}

/**
 * Imperatively attach `data-c108-anchor` to an external anchor element and
 * return a cleanup callback that restores its previous attribute state.
 * @param element - DOM element acting as the positioning anchor, or `null` when unavailable.
 * @param name - anchor identifier to attach as `data-c108-anchor`.
 * @returns cleanup callback that restores the previous attribute value or removes it.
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
