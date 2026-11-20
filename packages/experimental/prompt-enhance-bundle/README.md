---
description: "Enable the one-click prompt-enhancement composer control from the Plugins page."
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-prompt-enhance-bundle

English | [中文](README.zh.md)

## Summary

Add a composer button that rewrites the current draft into a clearer prompt through one auxiliary model call. Enable Prompt enhancement on the Web or Desktop Plugins page; shipped profiles leave it disabled. The control follows the default model route, edits the draft only, and never performs the task inside it. An unchanged draft is replaced in one undo step; a draft edited during the call is never overwritten silently.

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

Open Plugins and enable Prompt enhancement. With a Session open, a toolbar button appears before the submit action. Click it to send the trimmed draft to the model and replace the draft with the rewritten prompt. When the draft changed during the call, the control keeps the user's text and offers Replace anyway or Discard. Disabling the bundle removes the control and cancels any in-flight request.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Maintainer details — click to expand</summary>

The bundle patch inserts the `client-ui-prompt-enhance` plugin with its default `maxInputChars`, `maxOutputTokens`, and `timeoutMs`. The [GUI consumer](../client-ui-prompt-enhance/README.md) owns the Slot registration, the draft-revision guard, and the auxiliary model request; the generated Remote contribution mounts only while the bundle is enabled. The bundle itself adds no model-facing contribution.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

[Prompt-enhance consumer](../client-ui-prompt-enhance/README.md)

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through one auxiliary request owned by the [GUI consumer](../client-ui-prompt-enhance/README.md#model-experience); the bundle only composes the switchable plugin and adds no model context of its own.

#### KV Cache effect

The bundle contributes no model-visible content; the auxiliary call's cache behavior is described by the [GUI consumer](../client-ui-prompt-enhance/README.md#model-experience).

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Enhancement requires a live Session to record the model-visible call; without one the control reports an unavailable-Session failure.
- The rewrite may change the draft's structure or wording. A single click replaces the whole draft as one undo step; a draft edited during the call is never overwritten silently.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
