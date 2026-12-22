---
description: "Enterprise sign-in, first-use password change, profile and sign-out for the Web and Desktop workspace."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-settings-account

English | [中文](README.zh.md)

## Summary

Web and Desktop share a workspace login screen and an Account section under Settings.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

<a id="use-this-package"></a>
## Use this package

Sign in with your enterprise username and password. When the account requires a first-use password change, enter the current password, the replacement and its confirmation to continue. If startup renewal cannot reach the authentication service, retry the retained session or sign in again.

The Account page shows your username, display name, company and department. A notification bell in the `shell.trailing` seat pulls published updates after sign-in, polls every three minutes, refreshes lists older than ten seconds when opened, persists read markers per account in local storage, and renders notification bodies as plain text. If the profile request fails, retry from the same page. Sign out opens a confirmation that reports whether active tasks will stop.

<a id="desktop-onboarding"></a>
### Desktop sign-in

The workspace uses the same login and password-change screen on Desktop and Web. Interaction resumes when the Host confirms sign-in.

<a id="understand-the-implementation"></a>
## Understand the implementation

The account plugin shares one `account/watch` snapshot across the workspace overlay and settings slots. The overlay uses the existing workspace modal surface and holds the workspace inert while the initial snapshot is pending or authentication is required. A transport reconnect retains the last accepted snapshot.

The settings section appears only while signed in. A sign-out or expiry closes open Settings. The account plugin shares concurrent profile reads and discards a profile response if the account changes before it arrives.

<a id="further-exploration"></a>
## Further Exploration

The [account controller](../../api/account-controller/README.md) owns the Remote contract. The [credentials subsystem](../../../docs/subsystems/credentials.md) covers identity and storage.

<a id="model-experience"></a>
## Model Experience

None, as account credentials are reserved for authentication.

#### KV Cache effect

The model request prefix stays the same.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **The workspace overlay waits for the first account snapshot** — no workspace interaction is possible until the Host delivers or fails the initial `account/watch` snapshot.
- **A reconnecting page shows the last accepted snapshot** — the surface keeps the previously accepted account state and does not probe the authentication service itself.

<a id="dev-note"></a>
### Dev Note

The account plugin shares one `account/watch` snapshot with the workspace overlay and the Settings section; the [account controller](../../api/account-controller/README.md) owns the Remote contract.
