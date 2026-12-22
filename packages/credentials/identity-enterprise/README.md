---
description: "Enterprise authentication for the Host and account views and lifecycle events for clients."
kind: "package-reference"
---

# @deepseek-ai/dsh-identity-enterprise

English | [中文](README.zh.md)

## Summary

This Cordis plugin provides `ctx.enterpriseIdentity` for enterprise sign-in and first-login password changes. It publishes credential-free account views and lifecycle events for clients.

## Table of Contents

- [Use this package](#use-this-package)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

<a id="use-this-package"></a>
## Use this package

Mount the default export in a Host that provides `credentials` and `enterpriseConfig`. The plugin sends authentication requests only to the configured HTTPS base and refuses redirects. A first-login password change uses a restricted token held in memory. Successful sign-in saves the refresh grant through the local credential provider in `$DSH_HOME/.credentials.yaml` with mode `0600` on POSIX. Passwords stay in their requests and access tokens stay in memory. If certificate chain or hostname verification fails during sign-in, the client reports `tls-cert-error` and writes no grant.

On startup the Host checks the saved grant and starts a refresh in the background. A network or TLS failure preserves the grant so the caller can use `retryStartupRefresh()`. A rejected grant is removed and the user must sign in again.

Host requests share one refresh when the current access token has 60 seconds or less remaining. The rotated refresh token and latest profile are saved before the new access token is returned. Changes from a superseded session are discarded.

After a gateway refusal of the current access token, the Host refreshes once for a 401 and signs out immediately for a disabled account. Session expiry removes the local grant before emitting the sign-out notification with the previous username, when available, followed by the session-expired notification.

Use `signOut()` to remove the local grant before notifying clients and cancelling running turns. The Host sends the removed refresh token for revocation in the background. Transport failures and HTTP 5xx responses retry with delays from one second up to one minute.

`listNotifications(signal?)` pulls published client notifications from `{authBase}/notifications` with `X-DSH-Client-Key` and the current bearer token. A 401 refusal refreshes once and retries; a disabled account signs out and returns an empty list. Signed-out callers also receive an empty list, and malformed JSON is rejected before results reach clients.

Import account views and event declarations from `@deepseek-ai/dsh-identity-enterprise/types`. Import `ENTERPRISE_LLM_PROVIDER_ID` from `@deepseek-ai/dsh-identity-enterprise/provider-id` for the canonical client-safe provider ID.

The [credentials reference](../../../docs/subsystems/credentials.md#enterprise-identity) describes the forwarded notifications and documents the Host service.

## Model Experience

None, as the account views and lifecycle notifications stay outside model requests and Session logs.

#### KV Cache effect

The package leaves model request prefixes unchanged.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Pending revocations are process-local** — the Host keeps them in memory for its current lifetime; the server expires outstanding tokens through its configured token lifetime.

<a id="dev-note"></a>
### Dev Note

The [credentials subsystem](../../../docs/subsystems/credentials.md#enterprise-identity) owns the forwarded notifications and the Host service contract.
