/**
 * Plugins settings surface, node half. The empty apply exists so the plugin
 * appears in the host cordis.yml / Loader; the browser half registers the
 * `settings.plugins` dictionaries through exports["./client"], discovered
 * from the package.json dsh.client declaration. The Settings section and tab
 * chrome are not registered and this package owns no Host namespace.
 */

/** Host plugin body — no host-side behavior for this surface plugin. */
export function apply(): void {}
