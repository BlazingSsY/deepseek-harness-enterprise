---
description: "Built-in plugins settings dictionaries for the dsh web client; the retired Settings navigation entry and tab chrome are not registered."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-settings-plugins

English | [中文](README.zh.md)

## Summary

This package retains the browser dictionaries for the retired **Built-in plugins** settings section; it registers no Settings navigation entry and no tab chrome. Plugin configuration and management live on the sidebar's Plugins page, where each official plugin's companion package registers its page.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The Settings shell no longer renders a **Built-in plugins** section. Use the sidebar Plugins page to inspect, enable, configure, and install plugins. The package keeps its `inject` contract (`locale` only) and registers the `settings.plugins` dictionaries while mounted so dependent copy stays available even though no section entry renders.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The browser `apply` registers the `settings.plugins` dictionary through a fiber-owned effect and declares no `settings.section` registration or `settings.plugins.tab` declaration. The section component and its styles remain package-local and tested, but the shipping plugin never mounts them. The Host half is an empty `apply`, present only so the package holds a Loader row the client module system serves the browser half for.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [ui-settings-plugin-inventory](../ui-settings-plugin-inventory/README.md) — the read-only inventory package, also hidden from Settings navigation.
- [ui-settings](../ui-settings/README.md) — the domain base declaring `settings.section`.
- [ui-plugin-manager](../ui-plugin-manager/README.md) — the Plugins page where official plugins are configured.
- [ui-settings-shell](../ui-settings-shell/README.md), [ui-settings-agent-loop](../ui-settings-agent-loop/README.md), [ui-settings-subagent](../ui-settings-subagent/README.md), [ui-settings-web-search](../ui-settings-web-search/README.md) — the official configuration pages, one companion package each.

-----

<a id="model-experience"></a>
## Model Experience

None, as the package is a browser-side settings dictionary surface that registers no model surface.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Hidden from Settings navigation** — the plugin-inventory page is still available through its Remote contract, but no Settings route renders the tab chrome.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
