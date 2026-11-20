---
description: "Configure an independent Kylin client to use internal model and knowledge services without Internet access."
---

# Intranet client configuration

English | [中文](intranet-use.zh.md)

## Summary

This guide is for independent Kylin desktop clients that can reach internal services but cannot access the Internet. Prepare application binaries, local plugin packages, runtime dependencies, and required resources before transfer. The official installer accepts local directories and npm tarballs, but it may still need dependencies or build tools; validate each package without network access before deployment. This configuration adds no application updater or shared-user account system.

## Table of Contents

- [Models and diagnostics](#models-and-diagnostics)
- [Knowledge services](#knowledge-services)
- [Certificates and network configuration](#certificates-and-network-configuration)
- [Kylin acceptance](#kylin-acceptance)

<a id="models-and-diagnostics"></a>

## Models and diagnostics

Open **Settings → Intranet diagnostics** to read local runtime information, explicitly check the configured model directory, and preview or export a sanitized JSON report. Opening the page does not trigger the probe. The report includes only configuration presence, fixed failure categories, and platform facts; it excludes endpoints, credentials, proxy values, certificate paths, host names, and model names.

Configure the internal OpenAI-compatible endpoint, authentication, and model capabilities using [intranet model synchronization](../packages/llm/dsh-llm-intranet-sync/README.md). Model-list discovery alone cannot establish inference, tool-call, or image support. Verify an ordinary answer, a tool call with its result returned to the model, and an image on each model where those capabilities are declared. A fallback model list allows configuration while the service is unavailable; it does not make inference work without a model service.

Use the [local package installation guide](offline-plugins.md) to prepare and install plugins through the official package-spec dialog. Keep each tested package and its resources for operational recovery. After a lost installation response, inspect the installed plugin state before retrying; a local source does not prevent dependency resolution from accessing a registry.

<a id="knowledge-services"></a>

## Knowledge services

Choose the protocol already provided by the organization's knowledge service:

| Service | Configuration | Result |
|---|---|---|
| HTML, text, or JSON at known URLs | [HTTP overlay](../apps/cli/config/examples/intranet/knowledge-http.overlay.yml) | Existing `web_fetch` reads bounded text from approved origins. |
| Search, resources, or actions exposed through MCP | [MCP overlay](../apps/cli/config/examples/intranet/knowledge-mcp.overlay.yml) | Existing MCP tools and resources retain the server's permissions and search behavior. |

Replace example origins with administrator-approved endpoints before enabling either overlay. HTTP access uses exact scheme, hostname, and port; use the final URL because redirects are refused. Store `KNOWLEDGE_API_KEY` through the credential service, or remove `apiKeyEnv` for an anonymous internal site. The MCP example targets an approved read-only service that needs no token; authenticated MCP services need a deployment-specific configuration following the [MCP client reference](../packages/mcp/mcp-client/README.md). Do not commit real tokens in an overlay.

The HTTP provider performs direct DNS-pinned connections and does not use HTTP proxy variables. Its allowlist applies to this provider only; MCP and model endpoints are independently configured. Document indexing, embedding, access control, and semantic search remain with the knowledge server. These examples have local transport tests; the organization's actual service and certificate chain require deployment validation.

<a id="certificates-and-network-configuration"></a>

## Certificates and network configuration

Install the organization's CA certificate and configure `NODE_EXTRA_CA_CERTS` before launching the client when Node needs an additional trust root. Keep certificate verification enabled. Model and MCP networking use the application's proxy policy; configure `NO_PROXY` for directly reachable internal hosts where applicable. The intranet HTTP provider always connects directly. A proxy or CA variable being present does not prove that the target is reachable or that its certificate is valid.

The [client overlay](../apps/cli/config/examples/intranet/client.overlay.yml) disables public search, the public registry probe, product analytics, and session telemetry. These rows have different owners; the session-telemetry switch alone does not disable product analytics. Combine these rows with the desktop profile's existing configuration and the selected knowledge overlay, retaining unrelated settings. Review configured model, MCP, market, and tool endpoints as part of the deployment's network policy. The application configuration is not a system firewall.

<a id="kylin-acceptance"></a>

## Kylin acceptance

Validate x64 and ARM64 independently on the actual Kylin image. Use the [release verification procedure](kylin-releases.md#release-verification) and retain sanitized evidence with the architecture, OS version, application version, and plugin versions. A successful Windows build is not physical Kylin validation.

| Check | Evidence to retain |
|---|---|
| Cold start with external connectivity blocked | Start-to-ready time and memory after idle; no public-service retry loop. |
| AppImage and DEB | Launch result, native dependency failures, shortcut and icon behavior. |
| Chinese input and display scaling | Input method, desktop session, scale, multiline input, window resize. |
| Model operations | Discovery, ordinary response, cancellation, tool-result continuation, declared image support. |
| Local plugins | Directory and tarball installation, dependency availability without external access, version compatibility, script approval, restart. |
| Long sessions and documents | Scroll and input response with a representative session; file preview and exported document readability. |
| Native integrations | Terminal, sandbox availability, local speech model, browser and clipboard behavior where used. |

Measure the same workload before and after a change, using the same machine and model service. Separate service latency from client rendering and startup time. A disabled or unavailable sandbox must be reported explicitly; do not mark it as passed because an unconstrained command succeeds.

## Dev Note

No application upgrade service is configured by these examples.
