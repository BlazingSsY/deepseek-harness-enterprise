/**
 * Agent-preset surface plugin, node half. The empty apply exists so the plugin
 * appears in the host cordis.yml / Loader; the browser half ships the
 * new-session chip and session-header label through exports["./client"],
 * discovered from the package.json dsh.client declaration. Its Settings
 * section and General row are not registered.
 */

/** Host plugin body — no host-side behavior for this surface plugin. */
export function apply(): void {}
