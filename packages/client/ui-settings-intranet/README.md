---
description: "Inspect local deployment facts and explicitly probe the configured intranet model directory."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-settings-intranet

English | [中文](README.zh.md)

## Summary

The browser plugin registers the `settings.intranet` dictionaries but no longer renders a **Settings → Intranet diagnostics** entry. The package-local diagnostics component and the `intranetDiagnostics.report` Host Remote remain available for direct embedding and targeted use; reports cover runtime information and an explicit model-directory check and can be previewed and exported locally as JSON.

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

**Read local information** collects OS, architecture, OS release, Node.js and available glibc version. It reports only whether HTTP, HTTPS, general proxy, proxy bypass and additional CA settings are present. **Check intranet models** also calls the configured model-discovery operation and reports a model count or classified repair advice. It never changes model configuration or refreshes active routes.

The Host defaults to `discoveryNamespace: dsh-llm-intranet-sync` and `providerId: intranet-gateway`. Override these fields if the [intranet model plugin](../../llm/dsh-llm-intranet-sync/README.md) uses another Loader entry id or route id. The Client cannot supply a gateway URL or credential. LiveShare viewers cannot invoke this operation; deployment diagnostics remain owner-only. The discovery owner's timeout applies.

The page previews the complete report and offers **Export JSON**. Reports contain no endpoint URL, credential, proxy value, CA path, host name, model name or raw upstream error. The report stays in the page's memory until it is replaced or the page closes; export creates a browser download. Cancel or closing the page aborts its current request.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Host collection and Client rendering</summary>

The Host service exposes `intranetDiagnostics.report(probe, signal)` through a generated Remote contribution mounted by `api-remotes`. `probe: false` reads local facts only; `true` additionally calls the configured LLM discovery namespace. Structured error codes become fixed diagnosis values; the Client owns their translations. Service disposal aborts and awaits pending discovery operations. The browser entry registers only the `settings.intranet` dictionary; no `settings.section` entry is registered, and the component receives only the generated report operation when mounted directly.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Intranet use](../../../docs/intranet-use.md) covers deployment and target-machine checks.
- [Intranet model plugin](../../llm/dsh-llm-intranet-sync/README.md) owns discovery, credentials and route registration.

-----

<a id="model-experience"></a>
## Model Experience

### Deployment reports

#### What the model sees

The `intranetDiagnostics.report` operation contributes no model prompt or tool. Its reports are not added to conversations.

#### Token effect

Collection and export do not consume model tokens.

#### KV Cache effect

Reports do not alter a model request prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- A reachable model directory does not establish inference, tool-calling or image compatibility. Configuration presence does not establish proxy effectiveness or CA validity. FUSE, sandbox support and packaged-client startup require checks on the target machine. The page does not probe those capabilities or install updates.

<a id="dev-note"></a>
### Dev Note

Host tests cover redaction, explicit discovery, failure classes and disposal. Client tests cover explicit actions, preview/export, cancellation, unmount and generic transport failure copy.

The published Client entry bundles its CSS Modules. The package also includes compiler-emitted JavaScript and declarations under `lib/types/`; clients load the bundled `/client` export.
