---
description: "Discover model names from a configured intranet gateway and retain fallback names when discovery is unavailable."
kind: "package-reference"
---

# @deepseek-ai/dsh-llm-intranet-sync

English | [中文](README.zh.md)

## Summary

Use an intranet gateway's model list in the Kylin application without contacting a public model directory. Discovery uses the gateway URL and key you configure. If the gateway is unavailable or returns no models, configured fallback names remain selectable; inference still requires the gateway.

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

Enable this optional plugin in a Cordis composition that provides the `llm` service. Kylin includes the package without enabling an example gateway; this package is a plugin, not an installable profile bundle.

### Minimal configuration

Add the following list patch to the profile's `cordis.patch.yml`, replacing the example address and key with your deployment values. It inserts the plugin into the existing composition.

```yaml
- insert:
    - id: dsh-llm-intranet-sync
      name: '@deepseek-ai/dsh-llm-intranet-sync'
      config:
        baseUrl: 'http://192.168.1.100:8000/v1'
        apiKey: 'example-key'
```

| Field | Default | Meaning |
|---|---|---|
| `baseUrl` | Required | Gateway base URL; discovery uses `/models` below its `/v1` path. |
| `apiKey` | Required | Bearer credential for discovery and inference; an `!!js` expression can read a deployment-owned environment variable. |
| `fallbackModels` | `['deepseek-r1', 'deepseek-v3']` | Model names used when discovery fails or returns an empty list. |
| `discoveryTimeoutMs` | `3000` | Deadline for the complete model-list request. |
| `providerId` / `displayName` | `intranet-gateway` / `企业内网大模型服务` | Unique route id and selector label. |
| `models` | `[]` | Explicit per-model capabilities, overriding discovery and adding unlisted models; uses pi-ai model fields. |
| `defaultContextWindow` / `defaultMaxTokens` | `131072` / `16384` | Capacities used only when discovery and explicit model fields omit them. |
| `headers` | `{}` | Deployment headers for discovery and inference. |

For an existing profile entry, use an id-targeted list patch with the complete replacement `config`; [profile patch rules](../../boot/app-boot/README.md#use-this-package) describe replacement and insertion. A top-level `plugins:` object is not a profile patch list.

The shared [pi-ai adapter](../llm-pi-ai/README.md) preserves tool declarations, streamed tool calls, tool-result history, usage, and image input when `models[].input` includes `image` and the Host supplies attachments. Disclosed gateway capacities are retained; explicit `models` values take precedence. Models whose ids contain `r1` or `reasoner` inherit DeepSeek reasoning compatibility unless explicitly overridden. Configure actual capacities and capabilities for gateways whose `/models` response contains names only.

Discovery failures emit a coded warning and retain configured fallback names; invalid endpoint or credential configuration fails activation. The existing `llm.discoverModels` operation returns advertised metadata without changing configuration or active routes under the Loader entry id, or `dsh-llm-intranet-sync` for a direct mount. It cannot redirect stored credentials to another endpoint. Timeout is `INTRANET_DISCOVERY_TIMEOUT`, an empty catalog is `INTRANET_DISCOVERY_EMPTY`, caller cancellation is `ABORTED`, and other listing failures use `DISCOVERY_FAILED`; HTTP failures retain `failure.status`. Reload the plugin to adopt a refreshed catalog.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Discovery and provider registration</summary>

Cordis starts discovery when this plugin and `llm` are ready. The plugin validates a pi-ai profile and registers its adapter through the [LLM service](../llm/README.md); each prepared request captures that adapter's metadata and transport. Unload cancels and awaits pending discovery, and withdraws both the route and its discovery operation. See [the implementation](src/index.ts) for endpoint normalization and capability merging.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Cordis configuration](../../../docs/cordis-primer.md) explains plugin compositions.
- [Profile boot](../../boot/app-boot/README.md) owns user patch loading.
- [LLM service](../llm/README.md) owns model routing and requests.

-----

<a id="model-experience"></a>
## Model Experience

### Intranet model discovery

#### What the model sees

The discovery response changes the selectable model ids under `intranet-gateway`; this plugin adds no prompt text, tools, or conversation messages.

#### Token effect

Discovery and fallback names add no input tokens; the selected model's actual requests determine usage.

#### KV Cache effect

Discovery does not modify an existing request prefix. Choosing another model or endpoint may change cache availability, which belongs to the gateway.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Discovery runs during plugin activation and does not poll for later catalog changes; reload the plugin or restart the Host after changing the gateway configuration.
- Each active plugin needs a unique `providerId` and Loader entry id; another registration fails without replacing the existing provider.
- Fallback names are catalog metadata, not downloaded model weights. An unreachable gateway cannot perform inference even when its model names are listed.

<a id="dev-note"></a>
### Dev Note

Loader composition checks use mocked gateway responses; deployment-specific authentication and inference require validation against that gateway.
