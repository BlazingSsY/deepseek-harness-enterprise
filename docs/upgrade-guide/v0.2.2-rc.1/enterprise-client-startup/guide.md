---
kind: upgrade-guide
description: "Enterprise Web and Desktop startup now requires a valid embedded client configuration."
---

# Enterprise client configuration at startup

English | [中文](guide.zh.md)

## Change

Enterprise Web and Desktop previously mounted the workspace without an embedded client configuration. They now validate it before plugins start. If it is missing or invalid, `dsh web` serves HTTP 503 with an administrator message. Desktop Host reports the configuration path and error code to the desktop application.

Existing `dsh-llm-intranet-sync` patches with `baseUrl`, `apiKey`, `fallbackModels`, or `models` now fail validation. The plugin reads enterprise configuration and identity services. Its default provider id is `intranet`.

## Migration

1. Supply the installation's `resources/runtime/enterprise/enterprise.json`. For a source checkout, use `apps/desktop/enterprise.local.json`, or set `DSH_DESKTOP_ENTERPRISE_CONFIG` to a private file. Use JSON with `schema` set to `1`, HTTPS `authBase` and `gatewayBase`, and a nonempty `clientKey`. The optional `models` array carries model capabilities. Remove any `defaultModel` field. Linux release builders must supply the configuration on each packaging run, including when reusing a prepared runtime. See the [Linux packaging inputs](../../../kylin-releases.md).
2. To change an address after installation, set `authBase` or `gatewayBase` in `/etc/dsh-kylin/deploy.yml`. Keep the key in the embedded file. Use HTTPS addresses without user information, a query, or a fragment.
3. Remove the four retired fields from any `dsh-llm-intranet-sync` entry in your `cordis.patch.yml`, home patch, or overlay. Move model capability metadata to `enterprise.json` and update explicit references to the old default provider `intranet-gateway` to `intranet`.
4. Restart Desktop or `dsh web` and open the workspace. If startup reports `missing` or `invalid`, correct the reported file and restart.
