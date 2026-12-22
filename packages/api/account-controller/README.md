---
description: "Authenticated Remote commands and a live snapshot for the enterprise account."
kind: "package-reference"
---

# @deepseek-ai/dsh-api-account-controller

English | [中文](README.zh.md)

## Summary

The controller exposes enterprise identity to the Web and Desktop clients through the authenticated `account` Remote namespace.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)

<a id="use-this-package"></a>
## Use this package

`startSignIn({ username, password })` authenticates an enterprise account. If the returned state requires a password change, use `changePassword({ oldPassword, newPassword })`. `cancelSignIn(attemptId)` targets the named attempt. `retryStartupRefresh()` retries startup renewal when the snapshot offers it.

`listNotifications(signal?)` pulls published client notifications for the signed-in account and returns an empty list while signed out. `getState()` returns the current account projection. `watch(signal)` emits the initial available snapshot and subsequent changes. `getProfile()` reads the cached public profile and returns `null` outside a fully signed-in session. The account projection contains public profile and attempt information.

Call `hasRunningAccountTasks()` before showing sign-out confirmation. `signOut()` delegates local credential removal and background revocation to the identity service.

<a id="understand-the-implementation"></a>
## Understand the implementation

The Web composition mounts the controller with `enterpriseIdentity` and `agents`. `watchExpiry(signal)` delivers live expiry notifications to active subscribers. Remote clients also receive the forwarded `enterprise-identity/session-expired` and `enterprise-identity/signed-out` events.

<a id="further-exploration"></a>
## Further Exploration

See the [credentials subsystem](../../../docs/subsystems/credentials.md) for identity ownership and storage.

<a id="model-experience"></a>
## Model Experience

None, as account credentials are reserved for authentication.

#### KV Cache effect

The model request prefix stays the same.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **The profile reports the latest settled authentication** — the account projection reflects the most recent successful authentication or renewal, not in-flight attempts.

<a id="dev-note"></a>
### Dev Note

The identity service owns credential state and attempt ordering. The controller exposes the service's public results over Remote.
