---
description: "Discover and refresh models from the embedded enterprise gateway."
kind: "package-reference"
---

# @deepseek-ai/dsh-llm-intranet-sync

English | [中文](README.zh.md)

## Summary

The intranet catalog comes from the enterprise gateway. The Host fetches the signed-in account’s models at startup and after sign-in, then refreshes the catalog every 3 minutes by default. Sign-out immediately clears the catalog and cancels pending discovery. Discovery and inference use the current account’s access token and the embedded client key.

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

Enable this plugin in a Cordis composition that provides `llm`, `enterpriseConfig`, and `enterpriseIdentity`. The enterprise launcher supplies the gateway address and embedded model capabilities through `enterpriseConfig`.

### Minimal configuration

Add this list patch to the profile's `cordis.patch.yml` to mount the plugin.

```yaml
- insert:
    - id: dsh-llm-intranet-sync
      name: '@deepseek-ai/dsh-llm-intranet-sync'
```

| Field | Default | Meaning |
|---|---|---|
| `discoveryTimeoutMs` | `10000` | Deadline for the complete model-list request. |
| `providerId` / `displayName` | `intranet` / `机载` | Unique route id and selector label. |
| `refreshIntervalMs` | `180000` | Milliseconds from a successful refresh to the next scheduled fetch. |
| `probeInitialBackoffMs` / `probeMaxBackoffMs` | `5000` / `1800000` | Initial and maximum retry delays in milliseconds. Each successive failure doubles the wait, capped by both the maximum and the normal refresh interval. A successful probe updates the catalog and restores normal scheduling. |
| `defaultContextWindow` / `defaultMaxTokens` | `131072` / `16384` | Capacities used only when discovery and embedded model capabilities omit them. |
| `headers` | `{}` | Deployment headers for discovery and inference. |

To update an existing entry, target its id and supply the complete replacement `config`. Remove `baseUrl`, `apiKey`, `fallbackModels`, and `models` from existing plugin settings. See the [profile patch rules](../../boot/app-boot/README.md#use-this-package).

The shared [pi-ai adapter](../llm-pi-ai/README.md) preserves tool declarations, streamed tool calls, tool-result history, and usage. Discovery keeps the first entry for each model id. Gateway values take precedence for each capability, including explicit `false` for image input or reasoning; when image support is absent, the model is text-only. Missing or invalid non-modality fields use the embedded model’s values, then the configured defaults. Gateway descriptions are trimmed, bounded, and cached with the modality metadata. Image input requires Host attachments.

A successful empty listing clears the catalog. A failed refresh retains the current account’s last successful listing. `llm.discoverModels` probes the embedded gateway under the Loader entry id, or `dsh-llm-intranet-sync` for a direct mount, without changing the active catalog. The probe rejects requests that supply a different endpoint or an API key. Timeouts report `INTRANET_DISCOVERY_TIMEOUT` and caller cancellation reports `ABORTED`. HTTP errors retain their status and recognized server code.

When the gateway rejects the user token, discovery and inference can resend once with a replacement token for the same account. Inference can resend only before it delivers content. If discovery receives HTTP 401 with `client_key_invalid`, the Host reports `invalid-client-config`, stops retrying for the current sign-in and advises contacting an administrator. A disabled account is reported to the identity service.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Discovery and provider registration</summary>

Cordis activates the plugin after its three services are available. The plugin registers a pi-ai adapter through the [LLM service](../llm/README.md). Concurrent catalog refreshes share one fetch. The first success publishes the catalog, and later successes publish changes to the model list, names, descriptions, context windows, output limits, input modalities or reasoning settings. Each prepared request retains its model profiles. Unload stops the timer, cancels and awaits pending discovery, and withdraws the route and its discovery operation. See [the implementation](src/index.ts).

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

The discovery response changes the selectable model ids under `intranet`; this plugin adds no prompt text, tools, or conversation messages.

#### Token effect

Discovery adds no input tokens. Usage comes from requests to the selected model.

#### KV Cache effect

Discovery does not modify an existing request prefix. Choosing another model or endpoint may change cache availability, which belongs to the gateway.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The catalog is held in memory for the lifetime of the plugin instance.
- Each active plugin needs a unique `providerId` and Loader entry id; another registration fails without replacing the existing provider.

<a id="dev-note"></a>
### Dev Note

Loader composition checks use mocked gateway responses; deployment-specific authentication and inference require validation against that gateway.
